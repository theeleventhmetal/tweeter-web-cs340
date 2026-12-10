// AI-assisted: see AI-ATTRIBUTION.md
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  BatchWriteCommand,
  BatchWriteWriteRequest,
  DynamoDBDocumentClient,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { StatusDto } from "tweeter-shared";
import { FeedDao } from "../interface/FeedDao";

const TABLE_NAME = process.env.FEED_TABLE_NAME ?? "";

// DynamoDB's BatchWriteItem accepts at most 25 items per call.
const BATCH_WRITE_LIMIT = 25;

// Retry budget for a single batch's UnprocessedItems. FeedTable is
// deliberately capped at 100 WCU (see template.yaml), so throttling here is
// routine under load, not exceptional - without this retry, throttled items
// would silently never reach a follower's feed.
const MAX_RETRY_ATTEMPTS = 5;
const INITIAL_BACKOFF_MS = 200;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class DynamoFeedDao implements FeedDao {
  private readonly client = DynamoDBDocumentClient.from(
    new DynamoDBClient({})
  );

  public async addStatusToFeeds(
    followerAliases: string[],
    status: StatusDto
  ): Promise<void> {
    for (let i = 0; i < followerAliases.length; i += BATCH_WRITE_LIMIT) {
      const batch = followerAliases.slice(i, i + BATCH_WRITE_LIMIT);

      let unprocessed: BatchWriteWriteRequest[] = batch.map((alias) => ({
        PutRequest: { Item: { alias, ...status } },
      }));

      for (
        let attempt = 0;
        unprocessed.length > 0 && attempt < MAX_RETRY_ATTEMPTS;
        attempt++
      ) {
        if (attempt > 0) {
          await sleep(INITIAL_BACKOFF_MS * 2 ** (attempt - 1));
        }

        const result = await this.client.send(
          new BatchWriteCommand({
            RequestItems: { [TABLE_NAME]: unprocessed },
          })
        );

        unprocessed = result.UnprocessedItems?.[TABLE_NAME] ?? [];
      }
    }
  }

  public async getPageOfFeed(
    viewerAlias: string,
    pageSize: number,
    lastTimestamp: number | null
  ): Promise<[StatusDto[], boolean]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "alias = :alias",
        ExpressionAttributeValues: { ":alias": viewerAlias },
        ExclusiveStartKey: lastTimestamp
          ? { alias: viewerAlias, timestamp: lastTimestamp }
          : undefined,
        Limit: pageSize,
        ScanIndexForward: false,
      })
    );

    const items = (result.Items ?? []).map(({ alias, ...status }) => status as StatusDto);

    return [items, result.LastEvaluatedKey != null];
  }
}
