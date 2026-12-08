// AI-assisted: see AI-ATTRIBUTION.md
import { SQSEvent } from "aws-lambda";
import { DynamoDaoFactory } from "../../dao/DynamoDaoFactory";
import { FeedFanoutQueue } from "../../queue/FeedFanoutQueue";
import { StatusPostedMessage } from "../../queue/StatusQueue";

const followDao = new DynamoDaoFactory().createFollowDao();
const feedFanoutQueue = new FeedFanoutQueue();

// Consumes queue 1 ("new status posted", one message per postStatus call).
// For each message, pages the author's full follower list and republishes
// it in <=25-alias batches to queue 2, where FeedWriterLambda does the
// actual Feed-table writes. A thrown error fails the whole SQS batch
// (standard/no partial-batch-failure reporting), which is safe here since
// redelivery just re-publishes the same batches - FeedWriterLambda's writes
// are idempotent overwrites keyed by (alias, timestamp).
export const handler = async (event: SQSEvent): Promise<void> => {
  for (const record of event.Records) {
    const message: StatusPostedMessage = JSON.parse(record.body);

    const followerAliases = await followDao.getAllFollowerAliases(
      message.authorAlias
    );

    await feedFanoutQueue.publishBatches(followerAliases, message.status);
  }
};
