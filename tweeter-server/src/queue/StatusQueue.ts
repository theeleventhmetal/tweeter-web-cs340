// AI-assisted: see AI-ATTRIBUTION.md
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { StatusDto } from "tweeter-shared";

const QUEUE_URL = process.env.STATUS_UPDATE_QUEUE_URL ?? "";

export interface StatusPostedMessage {
  authorAlias: string;
  status: StatusDto;
}

export class StatusQueue {
  private readonly client = new SQSClient({});

  public async publishNewStatus(
    authorAlias: string,
    status: StatusDto
  ): Promise<void> {
    const message: StatusPostedMessage = { authorAlias, status };

    await this.client.send(
      new SendMessageCommand({
        QueueUrl: QUEUE_URL,
        MessageBody: JSON.stringify(message),
      })
    );
  }
}
