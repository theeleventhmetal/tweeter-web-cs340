// AI-assisted: see AI-ATTRIBUTION.md
import { SQSEvent } from "aws-lambda";
import { DynamoDaoFactory } from "../../dao/DynamoDaoFactory";
import { FeedBatchMessage } from "../../queue/FeedFanoutQueue";

const feedDao = new DynamoDaoFactory().createFeedDao();

// Consumes queue 2 ("write this batch of <=25 followers' feeds", produced
// by FanoutLambda). The SQS event source's ScalingConfig.MaximumConcurrency
// (see template.yaml) bounds how many of these run at once, so collectively
// they stay close to FeedTable's 100 WCU ceiling instead of all throttling
// each other simultaneously. A thrown error fails the whole SQS batch
// (standard/no partial-batch-failure reporting) - safe since redelivery
// just re-writes the same (alias, timestamp)-keyed items.
export const handler = async (event: SQSEvent): Promise<void> => {
  for (const record of event.Records) {
    const message: FeedBatchMessage = JSON.parse(record.body);

    await feedDao.addStatusToFeeds(message.followerAliases, message.status);
  }
};
