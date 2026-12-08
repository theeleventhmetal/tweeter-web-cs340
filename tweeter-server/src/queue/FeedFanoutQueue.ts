// AI-assisted: see AI-ATTRIBUTION.md
import {
  SendMessageBatchCommand,
  SendMessageBatchRequestEntry,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { StatusDto } from "tweeter-shared";

const QUEUE_URL = process.env.FEED_UPDATE_QUEUE_URL ?? "";

// DynamoDB's BatchWriteItem accepts at most 25 items per call, so each
// feed-batch message carries at most 25 follower aliases.
const BATCH_WRITE_LIMIT = 25;

// SQS's SendMessageBatch accepts at most 10 entries per call.
const SEND_MESSAGE_BATCH_LIMIT = 10;

export interface FeedBatchMessage {
  followerAliases: string[];
  status: StatusDto;
}

export class FeedFanoutQueue {
  private readonly client = new SQSClient({});

  public async publishBatches(
    followerAliases: string[],
    status: StatusDto
  ): Promise<void> {
    const messageBodies: string[] = [];

    for (let i = 0; i < followerAliases.length; i += BATCH_WRITE_LIMIT) {
      const message: FeedBatchMessage = {
        followerAliases: followerAliases.slice(i, i + BATCH_WRITE_LIMIT),
        status,
      };

      messageBodies.push(JSON.stringify(message));
    }

    for (let i = 0; i < messageBodies.length; i += SEND_MESSAGE_BATCH_LIMIT) {
      const entries: SendMessageBatchRequestEntry[] = messageBodies
        .slice(i, i + SEND_MESSAGE_BATCH_LIMIT)
        .map((MessageBody, index) => ({ Id: String(index), MessageBody }));

      await this.client.send(
        new SendMessageBatchCommand({ QueueUrl: QUEUE_URL, Entries: entries })
      );
    }
  }
}
