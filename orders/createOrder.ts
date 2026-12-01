import { createHash, randomUUID } from "crypto";
import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { TransactWriteCommand, GetCommand } from "@aws-sdk/lib-dynamodb";
import { db, productsTable, ordersTable } from "../shared/db";
import {
  created,
  badReq,
  forbidden,
  notFound,
  conflict,
  unavailable,
  internal,
} from "../shared/response";
import { getCaller, parseJsonBody } from "../shared/auth";
import { MAX_STOCK } from "../shared/productInput";

const MAX_ORDER_LINES = 40;

interface RequestedLine {
  sellerId: string;
  productId: string;
  quantity: number;
  expectedPrice?: number;
}

interface VerifiedLine {
  sellerId: string;
  productId: string;
  name: string;
  price: number;
  quantity: number;
}

const parseLines = (
  rawItems: unknown,
): { ok: true; lines: RequestedLine[] } | { ok: false; message: string } => {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { ok: false, message: "items は1件以上の配列で指定してください" };
  }

  const merged = new Map<string, RequestedLine>();

  for (const raw of rawItems) {
    const sellerId = raw?.sellerId;
    const productId = raw?.productId;
    const quantity = raw?.quantity;
    const price = raw?.price;

    if (
      typeof sellerId !== "string" ||
      sellerId.length === 0 ||
      typeof productId !== "string" ||
      productId.length === 0
    ) {
      return {
        ok: false,
        message: "各商品に sellerId と productId を指定してください",
      };
    }
    if (
      typeof quantity !== "number" ||
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > MAX_STOCK
    ) {
      return {
        ok: false,
        message: `数量は1以上${MAX_STOCK.toLocaleString()}以下の整数で指定してください`,
      };
    }
    if (price !== undefined && (typeof price !== "number" || !Number.isFinite(price))) {
      return { ok: false, message: "価格の形式が不正です" };
    }

    const key = `${sellerId}#${productId}`;
    const existing = merged.get(key);
    if (existing) {
      existing.quantity += quantity;
      if (existing.quantity > MAX_STOCK) {
        return { ok: false, message: "数量が多すぎます" };
      }
      if (typeof price === "number") {
        existing.expectedPrice = price;
      }
    } else {
      merged.set(key, {
        sellerId,
        productId,
        quantity,
        expectedPrice: typeof price === "number" ? price : undefined,
      });
    }
  }

  if (merged.size > MAX_ORDER_LINES) {
    return {
      ok: false,
      message: `一度に注文できる商品は${MAX_ORDER_LINES}種類までです`,
    };
  }

  return { ok: true, lines: Array.from(merged.values()) };
};


const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

// 同じ requestId で再送されたとき、同じ注文IDになるように
// 「購入者・requestId・出品者」から UUID 形式の注文IDを決める
const deriveOrderId = (buyerId: string, requestId: string, sellerId: string) => {
  const h = createHash("sha256")
    .update(`${buyerId}#${requestId}#${sellerId}`)
    .digest("hex");
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const findExistingOrders = async (buyerId: string, orderIds: string[]) => {
  const results = await Promise.all(
    orderIds.map((orderId) =>
      db.send(
        new GetCommand({
          TableName: ordersTable(),
          Key: { buyerId, orderId },
        }),
      ),
    ),
  );
  return results
    .map((r) => r.Item)
    .filter((item): item is Record<string, any> => item !== undefined);
};

// すでに保存済みの注文を、初回と同じ形のレスポンスで返す
const replayOrders = (orders: Record<string, any>[]) =>
  created({
    orderId: orders[0].orderId,
    orderIds: orders.map((o) => o.orderId),
    totalPrice: orders.reduce((sum, o) => sum + Number(o.totalPrice), 0),
    status: orders[0].status,
    createdAt: orders[0].createdAt,
  });

export const handler = async (
  e: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> => {
  try {
    const caller = getCaller(e);
    const buyerId = caller.sub;
    if (!buyerId) {
      return forbidden("認証情報が見つかりません");
    }
    if (caller.isSeller) {
      return forbidden("出品者アカウントでは注文できません");
    }

    const body = parseJsonBody(e.body);
    if (!body.ok) {
      return badReq("JSON の形式が不正です");
    }

    const requestId = body.value?.requestId;
    if (
      requestId !== undefined &&
      (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId))
    ) {
      return badReq("requestId の形式が不正です");
    }

    const parsed = parseLines(body.value?.items);
    if (!parsed.ok) {
      return badReq(parsed.message);
    }

    // 出品者ごとに1件の注文を作る。requestId があれば注文IDを固定して二重注文を防ぐ
    const orderIdBySeller = new Map<string, string>();
    for (const line of parsed.lines) {
      if (!orderIdBySeller.has(line.sellerId)) {
        orderIdBySeller.set(
          line.sellerId,
          requestId
            ? deriveOrderId(buyerId, requestId, line.sellerId)
            : randomUUID(),
        );
      }
    }
    const orderIds = Array.from(orderIdBySeller.values());

    // 再送（前回は保存できたが返事が届かなかった場合など）は、在庫チェックより先に
    // 保存済みの注文を返す。先に在庫を見ると、前回の注文で減った在庫で 409 になるため
    if (requestId) {
      const existing = await findExistingOrders(buyerId, orderIds);
      if (existing.length > 0) {
        return replayOrders(existing);
      }
    }

    const products = await Promise.all(
      parsed.lines.map((line) =>
        db.send(
          new GetCommand({
            TableName: productsTable(),
            Key: { sellerId: line.sellerId, productId: line.productId },
          }),
        ),
      ),
    );

    const verified: VerifiedLine[] = [];
    const missing: string[] = [];
    const priceChanged: string[] = [];
    const outOfStock: string[] = [];

    parsed.lines.forEach((line, i) => {
      const product = products[i].Item;
      if (!product) {
        missing.push(line.productId);
        return;
      }
      const currentPrice = Number(product.price);
      if (
        line.expectedPrice !== undefined &&
        line.expectedPrice !== currentPrice
      ) {
        priceChanged.push(line.productId);
      }
      if (Number(product.stock) < line.quantity) {
        outOfStock.push(line.productId);
      }
      verified.push({
        sellerId: line.sellerId,
        productId: line.productId,
        name: String(product.name ?? ""),
        price: currentPrice,
        quantity: line.quantity,
      });
    });

    if (missing.length > 0) {
      return notFound("販売が終了した商品がカートに含まれています");
    }
    if (priceChanged.length > 0) {
      return conflict(
        "価格が変更された商品があります。最新の価格をご確認ください",
        { reason: "PRICE_CHANGED", productIds: priceChanged },
      );
    }
    if (outOfStock.length > 0) {
      return conflict("在庫が不足している商品があります", {
        reason: "OUT_OF_STOCK",
        productIds: outOfStock,
      });
    }

    const createdAt = new Date().toISOString();

    const linesBySeller = new Map<string, VerifiedLine[]>();
    for (const line of verified) {
      const list = linesBySeller.get(line.sellerId) ?? [];
      list.push(line);
      linesBySeller.set(line.sellerId, list);
    }

    const transactItems: any[] = verified.map((line) => ({
      Update: {
        TableName: productsTable(),
        Key: { sellerId: line.sellerId, productId: line.productId },
        UpdateExpression: "SET stock = stock - :qty",
        ConditionExpression:
          "attribute_exists(productId) AND stock >= :qty AND price = :price",
        ExpressionAttributeValues: {
          ":qty": line.quantity,
          ":price": line.price,
        },
      },
    }));
    const stockUpdateCount = transactItems.length;

    let totalPrice = 0;

    for (const [sellerId, sellerLines] of linesBySeller) {
      const orderItems = sellerLines.map((line) => ({
        sellerId: line.sellerId,
        productId: line.productId,
        name: line.name,
        price: line.price,
        quantity: line.quantity,
        subtotal: line.price * line.quantity,
      }));
      const sellerTotal = orderItems.reduce((sum, item) => sum + item.subtotal, 0);
      totalPrice += sellerTotal;

      transactItems.push({
        Put: {
          TableName: ordersTable(),
          Item: {
            buyerId,
            orderId: orderIdBySeller.get(sellerId)!,
            sellerId,
            items: orderItems,
            totalPrice: sellerTotal,
            status: "confirmed",
            createdAt,
          },
          // 同じ requestId の注文がすでにあれば保存しない（同時に2回届いた場合の保険）
          ConditionExpression: "attribute_not_exists(orderId)",
        },
      });
    }

    try {
      await db.send(new TransactWriteCommand({ TransactItems: transactItems }));
    } catch (err: any) {
      if (err?.name !== "TransactionCanceledException") {
        throw err;
      }
      console.error("createOrder トランザクション中止:", err.CancellationReasons);

      // CancellationReasons は TransactItems と同じ順番で並ぶ
      const reasons: { Code?: string }[] = err.CancellationReasons ?? [];
      const failed = (from: number, to?: number) =>
        reasons.slice(from, to).some((r) => r?.Code === "ConditionalCheckFailed");

      if (requestId && failed(stockUpdateCount)) {
        const existing = await findExistingOrders(buyerId, orderIds);
        if (existing.length > 0) {
          return replayOrders(existing);
        }
      }
      if (reasons.length === 0 || failed(0, stockUpdateCount)) {
        return conflict(
          "在庫または価格が変更された商品があります。最新の内容をご確認ください",
          { reason: "CHANGED_DURING_ORDER" },
        );
      }
      // 同じ商品への同時注文の衝突（TransactionConflict）や、アクセス集中による制限など
      return unavailable(
        "注文が混み合っています。しばらくしてからもう一度お試しください",
        { reason: "RETRY" },
      );
    }

    return created({
      orderId: orderIds[0],
      orderIds,
      totalPrice,
      status: "confirmed",
      createdAt,
    });
  } catch (err: any) {
    console.error("createOrder エラー:", err);
    return internal();
  }
};
