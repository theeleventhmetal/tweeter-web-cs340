// AI-assisted: see AI-ATTRIBUTION.md
//
// One-off Milestone 4B load-test data generator: creates ~10,000 users and
// has all of them follow a single "celebrity" account, giving that account
// >=10,000 followers - the dataset the course requires for passoff timing
// tests (post as the celebrity, confirm the status reaches a follower's
// feed within 120s).
//
// Writes directly to the Users/Follows DynamoDB tables via BatchWriteItem
// (bypassing the Register/Follow Lambdas - far too slow one HTTP call at a
// time for ~20,000 total writes). Users/Follows are PAY_PER_REQUEST
// (on-demand), which auto-scales for bursts like this without any WCU
// dial to turn - unlike FeedTable, there's no capacity setting to bump
// before running this and revert after.
//
// Usage (from tweeter-server/):
//   USERS_TABLE_NAME=<UsersTable physical name> \
//   FOLLOWS_TABLE_NAME=<FollowsTable physical name> \
//   npm run seed
//
// Table physical names are in the CloudFormation stack's Resources tab, or
// `aws cloudformation describe-stack-resources --stack-name <stack>`.
// All seeded users share the password "password".

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  BatchWriteCommand,
  BatchWriteWriteRequest,
  DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { hash } from "bcryptjs";

const USERS_TABLE_NAME = process.env.USERS_TABLE_NAME ?? "";
const FOLLOWS_TABLE_NAME = process.env.FOLLOWS_TABLE_NAME ?? "";

const NUM_FOLLOWERS = 10_000;
const CELEBRITY_ALIAS = "@celebrity";
const SEEDED_USER_PASSWORD = "password";
const SALT_ROUNDS = 10;

const BATCH_WRITE_LIMIT = 25;
const MAX_RETRY_ATTEMPTS = 5;
const INITIAL_BACKOFF_MS = 200;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const chunk = <T,>(items: T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
};

async function batchWriteAllWithRetry(
  client: DynamoDBDocumentClient,
  tableName: string,
  writeRequests: BatchWriteWriteRequest[]
): Promise<void> {
  for (const batch of chunk(writeRequests, BATCH_WRITE_LIMIT)) {
    let unprocessed = batch;

    for (
      let attempt = 0;
      unprocessed.length > 0 && attempt < MAX_RETRY_ATTEMPTS;
      attempt++
    ) {
      if (attempt > 0) {
        await sleep(INITIAL_BACKOFF_MS * 2 ** (attempt - 1));
      }

      const result = await client.send(
        new BatchWriteCommand({ RequestItems: { [tableName]: unprocessed } })
      );

      unprocessed = result.UnprocessedItems?.[tableName] ?? [];
    }

    if (unprocessed.length > 0) {
      throw new Error(
        `Gave up after ${MAX_RETRY_ATTEMPTS} attempts with ${unprocessed.length} items still unprocessed against ${tableName}`
      );
    }
  }
}

async function main(): Promise<void> {
  if (!USERS_TABLE_NAME || !FOLLOWS_TABLE_NAME) {
    throw new Error(
      "USERS_TABLE_NAME and FOLLOWS_TABLE_NAME env vars are required"
    );
  }

  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const passwordHash = await hash(SEEDED_USER_PASSWORD, SALT_ROUNDS);

  const followerAliases = Array.from(
    { length: NUM_FOLLOWERS },
    (_, i) => `@loadtest${i}`
  );
  const allAliases = [CELEBRITY_ALIAS, ...followerAliases];

  console.log(`Writing ${allAliases.length} users to ${USERS_TABLE_NAME}...`);

  const userWriteRequests: BatchWriteWriteRequest[] = allAliases.map(
    (alias, i) => ({
      PutRequest: {
        Item: {
          alias,
          firstName: alias === CELEBRITY_ALIAS ? "The" : "Load",
          lastName: alias === CELEBRITY_ALIAS ? "Celebrity" : `Test${i}`,
          passwordHash,
          imageUrl: "",
        },
      },
    })
  );
  await batchWriteAllWithRetry(client, USERS_TABLE_NAME, userWriteRequests);
  console.log("Users written.");

  console.log(
    `Writing ${followerAliases.length} follow edges to ${FOLLOWS_TABLE_NAME}...`
  );

  const followWriteRequests: BatchWriteWriteRequest[] = followerAliases.map(
    (followerAlias) => ({
      PutRequest: {
        Item: { followerAlias, followeeAlias: CELEBRITY_ALIAS },
      },
    })
  );
  await batchWriteAllWithRetry(client, FOLLOWS_TABLE_NAME, followWriteRequests);
  console.log("Follow edges written.");

  console.log(
    `Done. ${CELEBRITY_ALIAS} now has ${followerAliases.length} followers. ` +
      `All seeded users share password "${SEEDED_USER_PASSWORD}".`
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
