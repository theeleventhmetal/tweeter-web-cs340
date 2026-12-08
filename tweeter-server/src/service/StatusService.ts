// AI-assisted: see AI-ATTRIBUTION.md
import { AuthToken, Status } from "tweeter-shared";
import { DaoFactory } from "../dao/DaoFactory";
import { FeedDao } from "../dao/interface/FeedDao";
import { StatusDao } from "../dao/interface/StatusDao";
import { StatusQueue } from "../queue/StatusQueue";
import { AuthorizationService } from "./AuthorizationService";

export class StatusService {
  private statusDao: StatusDao;
  private feedDao: FeedDao;
  private statusQueue: StatusQueue;
  private authorizationService: AuthorizationService;

  public constructor(daoFactory: DaoFactory) {
    this.statusDao = daoFactory.createStatusDao();
    this.feedDao = daoFactory.createFeedDao();
    this.statusQueue = new StatusQueue();
    this.authorizationService = new AuthorizationService(daoFactory);
  }

  public async loadMoreFeedItems(
    authToken: AuthToken,
    userAlias: string,
    pageSize: number,
    lastItem: Status | null
  ): Promise<[Status[], boolean]> {
    await this.authorizationService.validate(authToken);

    const [items, hasMore] = await this.feedDao.getPageOfFeed(
      userAlias,
      pageSize,
      lastItem?.timestamp ?? null
    );

    return [items.map((dto) => Status.fromDto(dto) as Status), hasMore];
  }

  public async loadMoreStoryItems(
    authToken: AuthToken,
    userAlias: string,
    pageSize: number,
    lastItem: Status | null
  ): Promise<[Status[], boolean]> {
    await this.authorizationService.validate(authToken);

    const [items, hasMore] = await this.statusDao.getPageOfStory(
      userAlias,
      pageSize,
      lastItem?.timestamp ?? null
    );

    return [items.map((dto) => Status.fromDto(dto) as Status), hasMore];
  }

  public async postStatus(
    authToken: AuthToken,
    newStatus: Status
  ): Promise<void> {
    const posterAlias = await this.authorizationService.validate(authToken);
    const statusDto = newStatus.toDto();

    // Only the fast, synchronous part happens here: write the author's own
    // Story, then hand off to the async fan-out pipeline (FanoutLambda ->
    // FeedWriterLambda) via queue 1, so this Lambda can return well under
    // the <1s perceived-latency budget regardless of follower count.
    await this.statusDao.postStatus(posterAlias, statusDto);
    await this.statusQueue.publishNewStatus(posterAlias, statusDto);
  }
}
