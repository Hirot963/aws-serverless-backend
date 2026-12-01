import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { QueryCommand, QueryCommandInput } from "@aws-sdk/lib-dynamodb";
import { db, productsTable } from "../shared/db";
import { ok, badReq, internal } from "../shared/response";
import { queryAll, scanAll } from "../shared/paginate";
import { PRODUCT_CATEGORIES } from "../shared/productInput";

// 画面設計書 S02: GET /products?limit=12、次ページは lastKey（カーソル方式）
const DEFAULT_PAGE_SIZE = 12;

type Item = Record<string, any>;

interface Cursor {
  createdAt: string;
  sellerId: string;
  productId: string;
}

// 新着順（createdAt 降順）。同じ日時のときも順番がぶれないよう sellerId・productId で決める
const compareItems = (a: Cursor | Item, b: Cursor | Item): number => {
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? 1 : -1;
  }
  const ak = `${a.sellerId}#${a.productId}`;
  const bk = `${b.sellerId}#${b.productId}`;
  return ak === bk ? 0 : ak < bk ? 1 : -1;
};

const isAfter = (item: Item, cursor: Cursor | null) =>
  !cursor || compareItems(item, cursor) > 0;

const encodeCursor = (item: Item) =>
  Buffer.from(
    JSON.stringify({
      createdAt: item.createdAt,
      sellerId: item.sellerId,
      productId: item.productId,
    }),
  ).toString("base64url");

const decodeCursor = (raw: string): Cursor | null => {
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    const valid = ["createdAt", "sellerId", "productId"].every(
      (k) => typeof c?.[k] === "string" && c[k].length > 0,
    );
    return valid ? { createdAt: c.createdAt, sellerId: c.sellerId, productId: c.productId } : null;
  } catch {
    return null;
  }
};

// category-createdAt-index を新しい順に読み、カーソルより後の商品を need 件集める。
// 境目の商品と同じ日時の商品が次のページに残っていると取りこぼすため、同じ日時が続く間は読み続ける
const collectByCategory = async (
  category: string,
  cursor: Cursor | null,
  need: number,
) => {
  const input: QueryCommandInput = {
    TableName: productsTable(),
    IndexName: "category-createdAt-index",
    KeyConditionExpression: cursor
      ? "category = :cat AND createdAt <= :cursorCreatedAt"
      : "category = :cat",
    ExpressionAttributeValues: cursor
      ? { ":cat": category, ":cursorCreatedAt": cursor.createdAt }
      : { ":cat": category },
    ScanIndexForward: false,
    Limit: need,
  };

  const collected: Item[] = [];
  let lastKey: Record<string, any> | undefined;
  do {
    const r = await db.send(new QueryCommand({ ...input, ExclusiveStartKey: lastKey }));
    const page = r.Items ?? [];
    collected.push(...page.filter((item) => isAfter(item, cursor)));
    lastKey = r.LastEvaluatedKey;

    if (collected.length >= need) {
      collected.sort(compareItems);
      const boundary = collected[need - 1].createdAt;
      const lastRead = page[page.length - 1];
      if (!lastRead || lastRead.createdAt < boundary) {
        break;
      }
    }
  } while (lastKey);
  return collected;
};

export const handler = async (
  e: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> => {
  try {
    const category = e.queryStringParameters?.category;
    const sellerId = e.queryStringParameters?.sellerId;
    const limitParam = e.queryStringParameters?.limit;
    const lastKeyParam = e.queryStringParameters?.lastKey;
    let limit: number | undefined;

    if (limitParam !== undefined) {
      limit = Number(limitParam);
      if (!Number.isInteger(limit) || limit < 1) {
        return badReq("limit は1以上の整数で指定してください");
      }
    }

    if (sellerId !== undefined && sellerId.length === 0) {
      return badReq("sellerId を指定してください");
    }

    let cursor: Cursor | null = null;
    if (lastKeyParam !== undefined) {
      cursor = decodeCursor(lastKeyParam);
      if (!cursor) {
        return badReq("lastKey の形式が不正です");
      }
    }

    // limit も lastKey もないときは、これまでどおり全件を返す（画面側でページ分けしているフロント向け）
    if (limit === undefined && !cursor) {
      const all = sellerId
        ? (
            await queryAll({
              TableName: productsTable(),
              KeyConditionExpression: "sellerId = :sellerId",
              ExpressionAttributeValues: { ":sellerId": sellerId },
            })
          ).filter((item) => !category || item.category === category)
        : category
          ? await queryAll({
              TableName: productsTable(),
              IndexName: "category-createdAt-index",
              KeyConditionExpression: "category = :cat",
              ExpressionAttributeValues: { ":cat": category },
              ScanIndexForward: false,
            })
          : await scanAll({ TableName: productsTable() });

      const items = all.sort(compareItems);
      return ok({ items, count: items.length });
    }

    // カーソル方式：limit + 1 件集めて、次のページがあるかを判定する
    const pageSize = limit ?? DEFAULT_PAGE_SIZE;
    const need = pageSize + 1;

    let candidates: Item[];
    if (sellerId) {
      // 出品者ごとの商品数は限られるので、まとめて読んでから並べる
      candidates = (
        await queryAll({
          TableName: productsTable(),
          KeyConditionExpression: "sellerId = :sellerId",
          ExpressionAttributeValues: { ":sellerId": sellerId },
        })
      ).filter((item) => (!category || item.category === category) && isAfter(item, cursor));
    } else if (category) {
      candidates = await collectByCategory(category, cursor, need);
    } else {
      // 全カテゴリ：カテゴリごとに新しい順に読み、まとめて並べ直す（テーブル全体の Scan を避ける）
      const perCategory = await Promise.all(
        PRODUCT_CATEGORIES.map((c) => collectByCategory(c, cursor, need)),
      );
      candidates = perCategory.flat();
    }

    candidates.sort(compareItems);
    const items = candidates.slice(0, pageSize);
    const hasMore = candidates.length > pageSize;

    return ok({
      items,
      count: items.length,
      ...(hasMore ? { lastKey: encodeCursor(items[items.length - 1]) } : {}),
    });
  } catch (err) {
    console.error(err);
    return internal();
  }
};
