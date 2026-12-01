import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`環境変数 ${name} が設定されていません`);
  }
  return value;
};

export const productsTable = () => requireEnv('PRODUCTS_TABLE');
export const ordersTable   = () => requireEnv('ORDERS_TABLE');
export const imageBucket   = () => requireEnv('IMAGE_BUCKET');
export const cloudfrontUrl = () => requireEnv('CLOUDFRONT_URL');
