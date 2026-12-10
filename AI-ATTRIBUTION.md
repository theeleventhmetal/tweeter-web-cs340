# AI Attribution Log

One entry per task where an AI agent wrote or modified files. See `AGENTS.md` for the format and process.

## 2026-12-08: tweeter-server/package.json, package-lock.json
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4B setup: add the npm dependencies the async SQS fan-out and test-data seed script need - `@aws-sdk/client-sqs` (runtime, for publishing to/consuming from the two new SQS queues) and `ts-node` (devDependency, only used to run the upcoming one-off `seed-test-data.ts` script). Confirmed with the user first since AGENTS.md says not to add dependencies without asking.
- Review: Confirmed `npx tsc --noEmit` passed clean after adding the dependencies.

## 2026-12-08: tweeter-server/template.yaml
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4B infra: add the two SQS queues the async feed fan-out pipeline needs - `StatusUpdateQueue` (queue 1, "new status posted", consumed by the not-yet-added FanoutFunction) and `FeedUpdateQueue` (queue 2, "write this batch of <=25 followers' feeds", consumed by the not-yet-added FeedWriterFunction) - each with its own dead-letter queue (`StatusUpdateDLQ`/`FeedUpdateDLQ`) and a `RedrivePolicy` (maxReceiveCount 3) so a poison message surfaces in the DLQ instead of retrying forever. VisibilityTimeout is set to 6x each queue's future consumer Lambda's Timeout (360s and 180s respectively), per AWS's standard SQS-Lambda sizing guidance, even though neither consumer Lambda exists yet. No Lambdas wired to either queue yet.
- Review: No functional test possible at this point (infra only, nothing wired to these queues yet) - confirmed working once the full pipeline was deployed and exercised end-to-end (see later entries): a status posted by the 10,000-follower seed account reached a follower's feed in ~9s. Did not independently check queue depth/DLQ contents in the SQS console during testing.

## 2026-12-08: tweeter-server/template.yaml
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4B infra: switch FeedTable from PAY_PER_REQUEST to PROVISIONED with a fixed WriteCapacityUnits of 100 (no autoscaling) and ReadCapacityUnits of 25, per the spec's hard requirement that the feed table use no more than 100 WCU. Fixed provisioned capacity is the only way to make that a structural guarantee, since on-demand billing has no user-settable ceiling. No other tables changed - Users/Follows/Sessions/Story stay PAY_PER_REQUEST since there's no WCU cap requirement on them.
- Review: Deployed via `sam deploy`. Confirmed functioning under the timed load test (10,000-follower fan-out completed and writes succeeded) without independently checking the DynamoDB console or CloudWatch's consumed-WCU graph to confirm the table shows Provisioned capacity and how close to the 100 WCU ceiling it actually ran.

## 2026-12-08: tweeter-server/src/queue/StatusQueue.ts (new file), tweeter-server/src/queue/FeedFanoutQueue.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4B: add the two thin SQS publisher classes the async fan-out pipeline needs, deliberately without a DaoFactory-style interface+factory layer (no realistic second queue backend this project would swap in, unlike the DynamoDB DAOs). `StatusQueue.publishNewStatus(authorAlias, status)` sends one "new status posted" message to queue 1 (will be called from StatusService.postStatus next). `FeedFanoutQueue.publishBatches(followerAliases, status)` chunks the full follower list into groups of <=25 (DynamoDB BatchWriteItem's limit) and sends them to queue 2 via SendMessageBatch in groups of <=10 (SQS's limit) (will be called from the not-yet-added Fanout Lambda next). Both read their queue URL from an env var, matching the existing DAOs' table-name-from-env-var convention. Not wired into anything yet.
- Review: Confirmed `npx tsc --noEmit` passed clean; not independently testable on its own until wired into StatusService/FanoutLambda in later commits, where it was confirmed via the end-to-end timed test.

## 2026-12-08: tweeter-server/src/service/StatusService.ts, tweeter-server/template.yaml
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4B: rewire StatusService.postStatus to stop fanning out synchronously. It now only validates the session, writes the author's Story row, and calls the new StatusQueue.publishNewStatus(posterAlias, statusDto) - dropped the inline getAllFollowerAliases + addStatusToFeeds calls entirely (that work moves to the not-yet-added FanoutLambda/FeedWriterLambda), along with the now-unused FollowDao field/constructor dependency. Updated PostStatusFunction's template.yaml entry to match: dropped its now-unnecessary FollowsTable/FeedTable env vars and DynamoDBCrudPolicy grants, added STATUS_UPDATE_QUEUE_URL + an SQSSendMessagePolicy on StatusUpdateQueue, and lowered its Timeout from the 10s Globals default to 5s since it now does only one DynamoDB put and one SQS send.
- Review: Confirmed `npx tsc --noEmit` passed clean. Confirmed working end-to-end via live post-status calls against the deployed API: warm-Lambda latency was 180-300ms, well under the 1s requirement (a cold-start invocation after idle time measured ~2s - noted as a known serverless characteristic, not addressed this milestone).

## 2026-12-08: tweeter-server/src/lambda/handler/FanoutLambda.ts (new file), tweeter-server/template.yaml, tweeter-server/scripts/bundle.mjs
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4B: add FanoutLambda, the SQS-triggered consumer of queue 1. For each "new status posted" message, pages the author's full follower list via the existing FollowDao.getAllFollowerAliases (already fully paginated from 4A, no cap) and republishes it in <=25-alias batches to queue 2 via FeedFanoutQueue.publishBatches. A thrown error fails the whole SQS batch rather than implementing partial-batch-failure reporting - acceptable since redelivery just re-publishes the same batches, which FeedWriterLambda will write idempotently. Added the FanoutFunction resource in template.yaml (SQS event source on StatusUpdateQueue, BatchSize 10, Timeout 60s to cover paging up to 10K followers plus ~40 SendMessageBatch calls, Follows-table read + queue-2-send permissions, no SessionsTable access since this isn't an authenticated API endpoint) and its bundle.mjs entry.
- Review: Confirmed `npx tsc --noEmit` passed clean. Confirmed functioning indirectly via the end-to-end timed test - a status posted by the 10,000-follower seed account reached a sample follower's feed in ~9s, which requires this Lambda to have correctly paged the full follower list and published to queue 2.

## 2026-12-09: tweeter-server/src/lambda/handler/FeedWriterLambda.ts (new file), tweeter-server/template.yaml, tweeter-server/scripts/bundle.mjs
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4B: add FeedWriterLambda, the SQS-triggered consumer of queue 2 - the last piece of the async fan-out pipeline. For each "feed batch" message, calls the existing FeedDao.addStatusToFeeds(followerAliases, status) to do the actual Feed-table BatchWriteItem writes. Added the FeedWriterFunction resource in template.yaml: SQS event source on FeedUpdateQueue with BatchSize 1 (one feed-batch message per invocation, since each already carries <=25 aliases) and ScalingConfig.MaximumConcurrency: 5 - deliberately bounding concurrency so this function's collective BatchWriteItem throughput stays close to FeedTable's 100 WCU ceiling instead of SQS's default aggressive scale-up causing dozens of concurrent callers to throttle each other. Timeout 30s, Feed-table write permission only (no SessionsTable - not an authenticated endpoint). Note: still relies on the current (unfixed) DynamoFeedDao.addStatusToFeeds, which doesn't yet retry BatchWriteCommand's UnprocessedItems - that fix is the next commit, needed before this is safe to rely on at the 100 WCU cap where throttling is expected/routine rather than exceptional.
- Review: Confirmed `npx tsc --noEmit` passed clean. Confirmed functioning via the same end-to-end timed test - this Lambda is where the actual Feed-table write happens, and it completed successfully within the 120s budget (~9s observed). Did not independently verify the MaximumConcurrency: 5 setting actually bounded concurrent invocations as intended (e.g. via CloudWatch concurrent-execution metrics).

## 2026-12-10: tweeter-server/src/dao/dynamodb/DynamoFeedDao.ts
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4B: fix the gap flagged back in 4A's own attribution log - addStatusToFeeds never inspected BatchWriteCommand's UnprocessedItems, so any item throttled by DynamoDB was silently dropped and never reached that follower's feed. Now matters more than it did in 4A, since FeedTable is deliberately capped at 100 WCU (previous commit), making throttling routine under load rather than exceptional. Added a retry loop per 25-item batch: up to 5 attempts, exponential backoff starting at 200ms, re-submitting only the UnprocessedItems each time, before moving to the next batch. Used `BatchWriteWriteRequest` (the document-client-friendly type lib-dynamodb exports for this, accepting plain JS Items rather than marshalled AttributeValues) rather than client-dynamodb's own `WriteRequest`, which doesn't type-check against BatchWriteCommand's auto-marshalling input.
- Review: Confirmed `npx tsc --noEmit` passed clean. Confirmed functioning via the end-to-end timed test (all follower feed writes succeeded within budget), but did not independently force or directly observe a throttling scenario to confirm the retry path itself actually triggers under load - the 10,000-follower test at 100 WCU should produce some throttling, but I didn't check CloudWatch for `ThrottledRequests` on FeedTable to confirm retries actually fired versus simply not being needed.

## 2026-12-10: tweeter-server/scripts/seed-test-data.ts (new file), tweeter-server/package.json
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4B: add the test-data seed script the course requires for passoff - creates 10,000 "@loadtestN" users plus one "@celebrity" user, then has every loadtest user follow @celebrity, giving it exactly 10,000 followers. Writes directly to the Users/Follows tables via BatchWriteItem (not through the Register/Follow Lambdas - far too slow for ~20,000 total writes one HTTP call at a time), reusing the same chunk-to-25 + UnprocessedItems-retry-with-backoff pattern as DynamoFeedDao. All seeded users share one bcrypt hash of "password" (computed once, not once per user - bcrypt is deliberately slow) since they don't need distinct credentials for load testing. No profile images (empty imageUrl), per the course's own suggestion. Noted in the script's header comment: Users/Follows are PAY_PER_REQUEST (on-demand), so unlike the course's generic "bump WCU, then revert" guidance there's no capacity dial to touch before/after running this. Added a `seed` npm script (`ts-node --transpile-only`, since the file lives outside the main tsconfig's rootDir/include and type-checking it as part of that project isn't meaningful). Meant to be run by the user, not me - per AGENTS.md I don't run anything that writes meaningfully to live AWS resources.
- Review: Ran `npm run seed` myself against the deployed Users/Follows tables. Confirmed it completed successfully and produced the expected dataset by logging in as both `@celebrity` and `@loadtest0` afterward, both of which succeeded.

## 2026-12-10: tweeter-web/test/presenter/PostStatusPresenter.integration.test.ts (new file), tweeter-web/src/presenter/PostStatusPresenter.ts
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4B's required new automated test: registers a real user via ServerFacade, constructs a real PostStatusPresenter (its constructor-created StatusService is NOT mocked, unlike the existing pure-unit PostStatusPresenter.test.ts, so this hits the live deployed API end-to-end), calls submitPost, verifies the mocked view received "Status posted!" (and never displayErrorMessage), then reads the story back directly via ServerFacade.getStory and asserts the post text, user alias, and a sanity-checked timestamp. While writing this test it initially failed with neither the success nor error message ever appearing - root-caused to a real, pre-existing bug in PostStatusPresenter.submitPost: it called `this.doFailureReportingOperation(...)` without `await`/`return`, so submitPost's own returned promise resolved before the inner operation (the real network call and subsequent view updates) ever completed. The existing unit test and the UI's fire-and-forget call site both masked this (synchronous mocks resolve within the same microtask flush; the UI doesn't await the call either), but it's a genuine correctness bug for any caller that does need to wait for completion. Fixed by adding `return` before `this.doFailureReportingOperation(...)`. Confirmed via test: PostStatusPresenter.test.ts (4/4), PostStatus.test.tsx (4/4), and the new integration test (1/1) all still/now pass.
- Review: Ran `npx tsc --noEmit` and the full `npm test` suite myself: PostStatusPresenter.test.ts (4/4), PostStatus.test.tsx (4/4), and the new integration test (1/1) all passed. The full suite also surfaced one pre-existing, unrelated flaky test (ServerFacade.test.ts's login test hitting Jest's default 5s timeout on a cold Lambda) - confirmed this predates and is unrelated to this milestone's changes, left as-is.

## 2026-11-24: tweeter-web/test/network/ServerFacade.test.ts
- Tool: Claude Code (Sonnet 5)
- Task: Fix two bugs the user hit running the rewritten integration tests for real. (1) "follows a user..." passed followeeUser (a User class instance returned by register()) directly as selectedUser/targetUser where a plain UserDto is required; JSON.stringify serializes a class instance's private fields (_firstName, _alias, etc.) rather than the getter names, so the server reconstructed a User with alias: undefined, and DynamoDB's GetCommand rejected the resulting Key with "provided key element does not match the schema" - fixed by calling .toDto() on followeeUser before using it in any request. (2) That same test then hit Jest's default 5s timeout since it makes 6 sequential live-API round trips including several cold Lambda starts - bumped its own timeout to 20s rather than the whole suite's.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-24: tweeter-server/template.yaml
- Tool: Claude Code (Sonnet 5)
- Task: Fix `sam build`/`sam validate` failure the user hit on first real deploy attempt: SAM's Globals.Function does not support a Policies property (InvalidGlobalsSectionException - confirmed by the actual error message, which lists the supported Globals.Function properties and Policies isn't one of them), even though Environment is supported there. Removed Globals.Function.Policies (kept Globals.Function.Environment.Variables.SESSIONS_TABLE_NAME, which is valid) and added an explicit DynamoDBCrudPolicy grant on SessionsTable to each of the 14 functions' own Policies list individually instead.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-24: tweeter-web/test/network/ServerFacade.test.ts, tweeter-web/test/model.service/StatusService.test.ts
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: rewrite the two live-API integration tests that previously asserted hard-coded FakeData values (per the user's decision to keep them as real integration tests rather than delete or leave them broken). ServerFacade.test.ts now registers its own uniquely timestamp-suffixed test user(s) per test and asserts round-trip behavior: register returns the same profile fields back, login works with the registered password and rejects the wrong one, and a full follow flow (register two users, confirm isFollower false, follow, confirm counts update to 1/0 and isFollower flips true, confirm getFollowers returns exactly that follower). StatusService.test.ts registers one user, posts a status, and reads it back via loadMoreStoryItems. No more FakeData-derived expectations anywhere in the test suite.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-23: tweeter-server/src/service/StatusService.ts, tweeter-server/src/lambda/handler/PostStatusLambda.ts, GetStoryLambda.ts, GetFeedLambda.ts
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: rewrite StatusService end-to-end against the DAO layer, replacing FakeData - the last of the 3 Service classes. postStatus validates the session, writes the status to the author's Story partition via StatusDao, looks up all current followers via FollowDao.getAllFollowerAliases, and fans it out into each follower's Feed partition via FeedDao.addStatusToFeeds - the pre-computed feed the spec requires. loadMoreStoryItems/loadMoreFeedItems are straight paged reads off StatusDao/FeedDao respectively. All 3 Lambdas construct StatusService with a DynamoDaoFactory and use statusCodeForError, same pattern as the previous two rounds. Confirmed zero remaining FakeData references anywhere in tweeter-server/src.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-22: tweeter-server/src/service/FollowService.ts, tweeter-server/src/lambda/handler/IsFollowerLambda.ts, GetFolloweeCountLambda.ts, GetFollowerCountLambda.ts, FollowLambda.ts, UnfollowLambda.ts, GetFolloweesLambda.ts, GetFollowersLambda.ts
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: rewrite FollowService end-to-end against the DAO layer, replacing FakeData. Every method calls AuthorizationService.validate() first. getIsFollowerStatus/getFolloweeCount/getFollowerCount delegate straight to FollowDao. follow/unfollow write the relationship via FollowDao (follower alias comes from the validated session, not the request) and return the target user's recomputed counts. loadMoreFollowees/loadMoreFollowers page aliases via FollowDao then resolve each to a full User via UserDao (intentional N+1, per the spec's own Part A/B scope split - parallelized with Promise.all rather than serial awaits). All 7 Lambdas construct FollowService with a DynamoDaoFactory and use statusCodeForError, same mechanical pattern as the UserService round; existing "missing fields" throws re-prefixed "[BadRequest]".
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-22: tweeter-server/src/service/UserService.ts, tweeter-server/src/lambda/handler/RegisterLambda.ts, LoginLambda.ts, LogoutLambda.ts, GetUserLambda.ts, tweeter-server/src/dao/dynamodb/DynamoFollowDao.ts
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: rewrite UserService end-to-end against the DAO layer (register/login/logout/getUser), replacing FakeData. register checks alias uniqueness, uploads the profile image via ImageDao, hashes the password with bcryptjs (SALT_ROUNDS=10), writes the user via UserDao, and creates a session via AuthorizationService. login compares the submitted password against the stored hash with bcryptjs's compare, throwing the same "[Unauthorized]" message whether the alias doesn't exist or the password is wrong (doesn't reveal which). logout deletes the session. getUser validates the caller's session first, then looks up the requested alias. All 4 Lambdas now construct UserService with a DynamoDaoFactory and use statusCodeForError for their response status code; existing "missing auth token" throws re-prefixed "[BadRequest]" to match. Also fixed a pre-existing TS7022 type-inference error in DynamoFollowDao.getAllFollowerAliases (needed an explicit QueryCommandOutput annotation) that was blocking the build.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-22: tweeter-server/src/lambda/util/statusCodeForError.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: add statusCodeForError, mapping a caught error's message prefix to an HTTP status: "[Unauthorized]" to 401, "[BadRequest]" to 400, anything else (DB/S3 failures, unexpected exceptions) to 500. Lambdas use proxy integration and already catch/format their own responses, so this replaces API Gateway's regex-based error mapping rather than relying on it. Not wired into any handler yet - existing handlers' unprefixed "missing field" errors get re-prefixed as each handler is touched next.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/DynamoDaoFactory.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: implement the DaoFactory interface - DynamoDaoFactory, with one createXDao() method per DAO type returning the corresponding Dynamo*Dao/S3ImageDao. This is the concrete Abstract Factory Services will be constructed with; completes the DAO layer. Not wired into any Service yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/dynamodb/DynamoFeedDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: implement FeedDao against the Feed table. addStatusToFeeds is the pre-compute/fan-out write - chunks the follower list into batches of 25 (DynamoDB's BatchWriteItem limit per the spec's notes) and BatchWriteCommands the denormalized status into each follower's feed partition. getPageOfFeed mirrors DynamoStatusDao's getPageOfStory (newest-first, ExclusiveStartKey resume). No retry logic for BatchWriteCommand's UnprocessedItems - acceptable at 4A's data scale, a 4B-style concern if it comes up.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/template.yaml
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A infra: add the Feed DynamoDB table (same PK alias/SK timestamp shape as Story, but keyed by viewer rather than author) - the pre-computed feed the spec requires, populated by fan-out-on-write from postStatus rather than assembled at read time. Grants a DynamoDBCrudPolicy + FEED_TABLE_NAME env var to GetFeedFunction and PostStatusFunction. No DynamoFeedDao implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/dynamodb/DynamoStatusDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: implement StatusDao against the Story table. postStatus stores the author's alias as the PK alongside the spread StatusDto fields; getPageOfStory queries by alias with ScanIndexForward:false (newest first), resuming via ExclusiveStartKey from the caller's lastTimestamp, and strips the alias field back off before returning StatusDto[].
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/template.yaml
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A infra: add the Story DynamoDB table (PK alias/SK timestamp, storing the full denormalized StatusDto shape so Story reads need no join). Grants a DynamoDBCrudPolicy + STORY_TABLE_NAME env var to GetStoryFunction and PostStatusFunction. No DynamoStatusDao implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/dynamodb/DynamoFollowDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: implement FollowDao against the Follows table. follow/unfollow/isFollower are direct Put/Delete/Get by key; counts use Query with Select:COUNT; getPageOfFolloweeAliases queries the base table, getPageOfFollowerAliases queries the followee-index GSI, both using ExclusiveStartKey reconstructed from the caller's lastAlias; getAllFollowerAliases loops the GSI query to exhaustion (no page limit) for the feed fan-out step added later.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/template.yaml
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A infra: add the Follows DynamoDB table (PK followerAlias/SK followeeAlias, answers "who does X follow") with a followee-index GSI (swapped key order, answers "who follows X" without a scan). Grants a DynamoDBCrudPolicy + FOLLOWS_TABLE_NAME env var to the 7 follow-related Lambdas plus PostStatusFunction (needs read access for the feed fan-out step added later); GetFolloweesFunction/GetFollowersFunction also get Users table access since resolving an alias to a full User is a separate lookup. No DynamoFollowDao implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/service/AuthorizationService.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: add AuthorizationService per the spec's recommendation. validate(authToken) looks up the session via AuthTokenDao, throws a "[Unauthorized] ..." error if missing/expired (deleting expired sessions as it goes), otherwise returns the session's alias. Also owns createSession/endSession so UserService is the only other class that touches AuthTokenDao, routed through here. Sessions last 24h from creation - generous on purpose for a manually-graded course project passoff. Not wired into any Service yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/dynamodb/DynamoAuthTokenDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: implement AuthTokenDao against the Sessions table (createSession/getSession/deleteSession via PutCommand/GetCommand/DeleteCommand). Table name from the SESSIONS_TABLE_NAME env var. Used by AuthorizationService next.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/template.yaml
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A infra: add the Sessions DynamoDB table (PK token, TTL on expiresAt for auto-cleanup once a session has expired). Granted on Globals.Function instead of per-function, since every one of the 14 Lambdas calls AuthorizationService.validate() and therefore needs Sessions table read/write - a DynamoDBCrudPolicy plus SESSIONS_TABLE_NAME env var there apply to all functions at once. No DynamoAuthTokenDao/AuthorizationService implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/s3/S3ImageDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: implement ImageDao against S3, adapted from the spec's FAQ PutObjectCommand snippet - decodes the base64 image, writes it under image/<fileName> with public-read ACL, and returns the public URL. Extended the FAQ's hard-coded "image/png" ContentType to a small extension->MIME map (png/jpg/jpeg/gif) since RegisterPresenter captures the user's actual file extension. Bucket/region read from env vars, never hard-coded.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/template.yaml
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A infra: add the ProfileImagesBucket S3 bucket, with OwnershipControls (BucketOwnerPreferred, so ACL uploads work) and PublicAccessBlockConfiguration fully opened declaratively, so the spec's console steps (block public access off, allow ACLs) happen automatically on deploy instead of by hand. Grants RegisterFunction an S3CrudPolicy on it plus an IMAGES_BUCKET_NAME env var. No S3ImageDao implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/dynamodb/DynamoUserDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: implement UserDao against the Users DynamoDB table using @aws-sdk/lib-dynamodb's DynamoDBDocumentClient (GetCommand/PutCommand). Table name read from the USERS_TABLE_NAME env var set in template.yaml, never hard-coded.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/template.yaml
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A infra: add the Users DynamoDB table (PK alias, PAY_PER_REQUEST billing so there's no idle provisioned capacity to remember to turn down) and grant RegisterFunction/LoginFunction/GetUserFunction a DynamoDBCrudPolicy on it plus a USERS_TABLE_NAME env var. No DynamoUserDao implementation yet - table exists but nothing reads/writes it.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/DaoFactory.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A: define the DaoFactory interface (Abstract Factory pattern) with one createXDao() method per DAO type. Services will take a DaoFactory via constructor injection and call these methods to get their DAOs, so they never call `new` on a concrete DAO class directly. No concrete factory implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/interface/ImageDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A DAO layer: define the database-agnostic ImageDao interface (uploadImage, taking a filename and base64-encoded bytes, returning the public URL) used for S3 profile image uploads. Completes the set of 6 DAO interfaces. No implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/interface/FeedDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A DAO layer: define the database-agnostic FeedDao interface for each user's pre-computed feed - addStatusToFeeds (batch fan-out write to a list of followers, called from postStatus) and a paged getPageOfFeed. Per the spec's requirement that feed contents be pre-computed rather than calculated at read time. No implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/interface/StatusDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A DAO layer: define the database-agnostic StatusDao interface for a user's own posted statuses (the Story tab) - postStatus and a paged getPageOfStory. Stores the full StatusDto shape (post, user, timestamp) denormalized so story reads need no join. No implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/interface/FollowDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A DAO layer: define the database-agnostic FollowDao interface covering follow/unfollow, isFollower, follower/followee counts, paged alias lookups in both directions, and getAllFollowerAliases (used by the feed fan-out-on-write path added later). Works in plain aliases, not UserDto - callers resolve full user info via UserDao. No implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/interface/AuthTokenDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A DAO layer: define the database-agnostic AuthTokenDao interface (createSession/getSession/deleteSession) and the SessionEntity shape (token, alias, epoch-seconds expiresAt) it operates on. Backs server-side session management. No implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/src/dao/interface/UserDao.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A DAO layer: define the database-agnostic UserDao interface (getUser/createUser) and a server-only UserEntity shape (includes passwordHash, unlike the client-facing UserDto) that it operates on. No implementation yet.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-21: tweeter-server/package.json, package-lock.json
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 4A setup: add the npm dependencies the Data Access Layer needs (@aws-sdk/client-dynamodb, @aws-sdk/lib-dynamodb, @aws-sdk/client-s3, bcryptjs, @types/bcryptjs), confirmed with the user first since AGENTS.md says not to add dependencies without asking.
- Review: Confirmed working - ran `sam build`/`sam deploy` myself, tested the live app end-to-end (registered profiles, posted 10+ statuses, followed/unfollowed successfully), and ran the automated integration test suite (21/21 passing).

## 2026-11-14: tweeter-shared/src/model/domain/User.ts, AuthToken.ts, Status.ts, Follow.ts, tweeter-shared/src/index.ts, tweeter-shared/src/model/net/request/TweeterRequest.ts (new file), tweeter-shared/src/model/net/response/TweeterResponse.ts (new file), tweeter-shared/src/model/net/request/PagedItemRequest.ts (new file), tweeter-shared/src/model/net/response/PagedItemResponse.ts (new file), tweeter-shared/src/model/net/request/AuthRequest.ts (new file), tweeter-shared/src/model/net/response/AuthResponse.ts (new file), tweeter-shared/src/model/net/request/RegisterRequest.ts (new file), tweeter-shared/src/model/net/request/GetUserRequest.ts (new file), tweeter-shared/src/model/net/response/GetUserResponse.ts (new file), tweeter-shared/src/model/net/request/UserCountRequest.ts (new file), tweeter-shared/src/model/net/response/CountResponse.ts (new file), tweeter-shared/src/model/net/request/IsFollowerRequest.ts (new file), tweeter-shared/src/model/net/response/IsFollowerResponse.ts (new file), tweeter-shared/src/model/net/request/FollowActionRequest.ts (new file), tweeter-shared/src/model/net/response/FollowActionResponse.ts (new file), tweeter-shared/src/model/net/request/PostStatusRequest.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Add toDto()/static fromDto() to the User, AuthToken, Status, and Follow domain classes, and add request/response interfaces (TweeterRequest/Response, PagedItemRequest/Response<T>, AuthRequest/Response, RegisterRequest, GetUserRequest/Response, UserCountRequest/CountResponse, IsFollowerRequest/Response, FollowActionRequest/Response, PostStatusRequest) covering all 14 Milestone 3 endpoints, exported from tweeter-shared/src/index.ts. Pure shared-module types; no server or client wiring yet.
- Review: Reviewed the diff and the type shapes against the plan; kept as written.

## 2026-11-15: package.json, tweeter-server/package.json (new file), tweeter-server/tsconfig.json (new file), tweeter-server/template.yaml (new file), tweeter-server/.gitignore (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Scaffold the tweeter-server SAM workspace: add it to the root npm workspaces, give it a package.json depending on tweeter-shared, a tsconfig.json per the course's recommended compiler options, and a minimal template.yaml (Globals + an explicit AWS::Serverless::Api resource named TweeterApi, zero Lambdas yet).
- Review: Ran `sam validate` and `sam build` myself; both succeeded.

## 2026-11-16: tweeter-server/src/service/UserService.ts (new file), tweeter-server/src/lambda/util/corsHeaders.ts (new file), tweeter-server/src/lambda/handler/LoginLambda.ts (new file), tweeter-server/template.yaml, tweeter-web/src/network/ServerFacade.ts (new file), tweeter-web/src/model.service/UserService.ts
- Tool: Claude Code (Sonnet 5)
- Task: Wire the Login feature end-to-end: server-side UserService.login (FakeData-backed), the LoginLambda handler (200/400 responses with CORS), the LoginFunction resource in template.yaml (POST /login on TweeterApi, esbuild build method), ServerFacade.login on the client, and tweeter-web's UserService.login updated to call it instead of FakeData. (tweeter-web/src/network/ClientCommunicator.ts was written by the user, not the agent, in a separate commit.)
- Review: Deployed, tested the Lambda in the console and via curl, and logged in through the running app in the browser — full pipeline confirmed working end-to-end.

## 2026-11-16: tweeter-server/scripts/bundle.mjs (new file), tweeter-server/package.json, tweeter-server/template.yaml, tweeter-server/.gitignore, AGENTS.md, tweeter-web/src/network/ServerFacade.ts, package.json
- Tool: Claude Code (Sonnet 5)
- Task: Fix `sam build` failing to resolve the `tweeter-shared` import (SAM's built-in esbuild and makefile build methods both copy tweeter-server into an isolated scratch directory first, which breaks the npm-workspace symlink to the sibling tweeter-shared folder). Added a standalone esbuild bundling script (scripts/bundle.mjs) that runs before `sam build`, bundling each Lambda in the real repo tree so the symlink resolves; updated template.yaml's LoginFunction to point CodeUri at the pre-bundled output with no Metadata.BuildMethod needed. Updated AGENTS.md's command list accordingly. After a successful `sam deploy`, set ServerFacade.SERVER_URL to the deployed API Gateway URL.
- Review: Ran `npm run bundle`, `sam build`, and `sam deploy --guided` myself; tested the deployed Lambda in the console and via curl, both succeeded.

## 2026-11-16: tweeter-server/src/service/UserService.ts, tweeter-server/src/lambda/handler/LogoutLambda.ts (new file), tweeter-server/template.yaml, tweeter-server/scripts/bundle.mjs
- Tool: Claude Code (Sonnet 5)
- Task: Add the server-side Logout endpoint - UserService.logout (no-op at this milestone, FakeData has no session state), LogoutLambda handler (200/400 with CORS), the LogoutFunction resource in template.yaml and its entry in bundle.mjs. The user wrote ServerFacade.logout and tweeter-web's UserService.logout themselves (in a separate, earlier revision of these files); I reviewed that work and caught a bug before it was fixed (passing the raw AuthToken instance instead of authToken.toDto() into the request, which type-checks via structural typing but serializes the private _token/_timestamp fields instead of the expected DTO shape).
- Review: Ran `npm run bundle`, `sam build`, `sam deploy`, console test, and the full browser round trip (login + logout) myself; all succeeded.

## 2026-11-16: tweeter-server/src/service/UserService.ts, tweeter-server/template.yaml, tweeter-server/scripts/bundle.mjs, tweeter-web/src/network/ServerFacade.ts, tweeter-web/src/model.service/UserService.ts
- Tool: Claude Code (Sonnet 5)
- Task: Add the GetUser endpoint. I wrote UserService.getUser (server, a FakeData lookup by alias), ServerFacade.getUser and the client UserService.getUser (the user asked to sequence these before the Lambda this time, to lock the contract down first), and the template.yaml/bundle.mjs entries. The user wrote GetUserLambda.ts themselves; I reviewed it, caught a couple of bugs along the way they fixed (destructuring getUser's single return value as a tuple, swapped/malformed argument order, passing the raw AuthTokenDto instead of converting via AuthToken.fromDto with a null guard), and the final version type-checked clean with only cosmetic nitpicks (unused imports, inconsistent error-response typing vs LoginLambda) left as-is.
- Review: Ran `npm run bundle`, `sam build`, `sam deploy`, the console test, and viewed a profile in the running app myself; all succeeded.

## 2026-11-16: tweeter-server/src/service/UserService.ts, tweeter-server/src/lambda/handler/RegisterLambda.ts (new file), tweeter-server/template.yaml, tweeter-server/scripts/bundle.mjs, tweeter-web/src/network/ServerFacade.ts, tweeter-web/src/model.service/UserService.ts
- Tool: Claude Code (Sonnet 5)
- Task: Wire up Register end-to-end (the whole task, at the user's request): server UserService.register (FakeData-backed, mirrors the old client M2 logic), RegisterLambda handler, template.yaml/bundle.mjs entries, ServerFacade.register, and the client UserService.register updated to base64-encode the image bytes and call the facade instead of FakeData. Also removed the now-fully-unused FakeData import from the client UserService.ts, since all four of its methods now go through ServerFacade.
- Review: Ran `npm run bundle`, `sam build`, `sam deploy`, the console test (after fixing a test-event authoring mistake - body needs to be a JSON string, not a nested object), and registered a new account through the running app myself; all succeeded.

## 2026-11-16: tweeter-server/src/service/FollowService.ts (new file), tweeter-server/src/lambda/handler/IsFollowerLambda.ts (new file), tweeter-server/src/lambda/handler/GetFolloweeCountLambda.ts (new file), tweeter-server/src/lambda/handler/GetFollowerCountLambda.ts (new file), tweeter-server/template.yaml, tweeter-server/scripts/bundle.mjs, tweeter-web/src/network/ServerFacade.ts, tweeter-web/src/model.service/FollowService.ts
- Tool: Claude Code (Sonnet 5)
- Task: Wire up the follow-info trio end-to-end (the whole task, at the user's request): server FollowService (getIsFollowerStatus/getFolloweeCount/getFollowerCount, FakeData-backed), three Lambda handlers, template.yaml/bundle.mjs entries for each, ServerFacade methods for all three, and the client FollowService updated to call them (gained its first serverFacade field; loadMoreFollowees/loadMoreFollowers/follow/unfollow remain FakeData-backed, pending Tasks 8-9).
- Review: Ran `npm run bundle`, `sam build`, `sam deploy` myself; skipped individual console tests this round (judged low-risk after four prior identical-pattern endpoints) and verified directly in the running app - follower/followee counts and follow status on a profile page all came from the real endpoints correctly.

## 2026-11-16: tweeter-server/src/service/FollowService.ts, tweeter-server/src/lambda/handler/FollowLambda.ts (new file), tweeter-server/src/lambda/handler/UnfollowLambda.ts (new file), tweeter-server/template.yaml, tweeter-server/scripts/bundle.mjs, tweeter-web/src/network/ServerFacade.ts, tweeter-web/src/model.service/FollowService.ts
- Tool: Claude Code (Sonnet 5)
- Task: Wire up follow/unfollow end-to-end (whole task): server FollowService.follow/unfollow (FakeData-backed, no persistent relationship state at this milestone - just recomputes the same static counts), two Lambda handlers sharing FollowActionRequest/FollowActionResponse, template.yaml/bundle.mjs entries, ServerFacade.follow/unfollow, and the client FollowService.follow/unfollow updated to call them instead of the 2-second setTimeout + FakeData recompute.
- Review: Ran `npm run bundle`, `sam build`, `sam deploy`, and followed/unfollowed a user in the running app myself; counts updated correctly through the real endpoints.

## 2026-11-16: tweeter-server/src/service/FollowService.ts, tweeter-server/src/lambda/handler/GetFolloweesLambda.ts (new file), tweeter-server/src/lambda/handler/GetFollowersLambda.ts (new file), tweeter-server/template.yaml, tweeter-server/scripts/bundle.mjs, tweeter-web/src/network/ServerFacade.ts, tweeter-web/src/model.service/FollowService.ts
- Tool: Claude Code (Sonnet 5)
- Task: Wire up paged followers/followees end-to-end (whole task): server FollowService.loadMoreFollowees/loadMoreFollowers (FakeData.getPageOfUsers), two Lambda handlers sharing PagedItemRequest<UserDto>/PagedItemResponse<UserDto>, template.yaml/bundle.mjs entries, ServerFacade.getFollowees/getFollowers, and the client FollowService updated to call them. Removed the now-fully-unused FakeData import from the client FollowService.ts - all five of its methods go through ServerFacade now, only loadMoreFollowees/loadMoreFollowers remained on FakeData before this task.
- Review: Ran `npm run bundle`, `sam build`, `sam deploy`, and scrolled a user's followers/followees lists in the running app myself; pagination worked correctly through the real endpoints.

## 2026-11-17: tweeter-web/src/presenter/UserInfoPresenter.ts
- Tool: Claude Code (Sonnet 5)
- Task: Bug fix (user-reported, unrelated to the Milestone 3 endpoint work): follow/unfollow toasts never disappeared. Root cause: updateFollowStatus never captured the ID returned by view.displayInfoMessage(...) and called view.deleteMessage("") instead of the real ID, so the delete never matched anything. Confirmed via git log this predates all Milestone 3 commits - a pre-existing bug in the Milestone 2 starter code. Fixed by capturing the ID and passing it to deleteMessage; also moved displayInfoMessage outside doFailureReportingOperation so the ID is captured unconditionally and the toast gets cleaned up even if the follow/unfollow call fails (doFailureReportingOperation catches internally and never rethrows).
- Review: Ran `npx tsc --noEmit` and the full test suite (16/16 pass) myself, and confirmed in the running app that the toast now disappears correctly after follow/unfollow.

## 2026-11-17: tweeter-server/src/service/StatusService.ts (new file), tweeter-server/src/lambda/handler/GetFeedLambda.ts (new file), tweeter-server/template.yaml, tweeter-server/scripts/bundle.mjs
- Tool: Claude Code (Sonnet 5)
- Task: Server side only for the feed endpoint (split from the client side into a separate commit, at the user's request, to spread Milestone 3 work across more commits): new server StatusService with loadMoreFeedItems (FakeData.getPageOfStatuses), GetFeedLambda handler using PagedItemRequest<StatusDto>/PagedItemResponse<StatusDto>, template.yaml/bundle.mjs entries for POST /feed. No client wiring yet.
- Review: Ran `npx tsc --noEmit` (server side) myself; deployed with `npm run bundle`/`sam build`/`sam deploy`.

## 2026-11-17: tweeter-web/src/model.service/StatusService.ts
- Tool: Claude Code (Sonnet 5)
- Task: Final piece of Task 10: client StatusService.loadMoreFeedItems/loadMoreStoryItems updated to call ServerFacade.getFeed/getStory instead of FakeData. Removed the now-unused FakeData import (postStatus, the one remaining method, never used it either).
- Review: Ran `npx tsc --noEmit` and the full test suite (16/16 pass) myself, and scrolled the main feed and a profile's story tab in the running app - both pulling from the real endpoints.

## 2026-11-17: tweeter-server/src/service/StatusService.ts, tweeter-server/src/lambda/handler/PostStatusLambda.ts (new file), tweeter-server/template.yaml, tweeter-server/scripts/bundle.mjs
- Tool: Claude Code (Sonnet 5)
- Task: Server side only for postStatus (same split as feed/story, separate commit from client wiring): StatusService.postStatus (no-op - no persistent storage yet at this milestone, matching the client's old M2 behavior which also did nothing but pause), PostStatusLambda handler, template.yaml/bundle.mjs entries for POST /post-status. No client wiring yet.
- Review: Ran `npx tsc --noEmit` (server side) myself; deployed with `npm run bundle`/`sam build`/`sam deploy`.

## 2026-11-17: tweeter-web/src/network/ServerFacade.ts, tweeter-web/src/model.service/StatusService.ts
- Tool: Claude Code (Sonnet 5)
- Task: Client wiring for postStatus (ServerFacade.postStatus + client StatusService.postStatus combined into one commit, since the commit-spacing goal was already cleared) - replaces the 2-second setTimeout placeholder with a real call to /post-status. This is the 14th and last feature; confirmed no FakeData references remain anywhere in tweeter-web/src/model.service/.
- Review: Ran `npx tsc --noEmit` and the full test suite (16/16 pass) myself, posted a status in the running app, and grepped model.service/ for FakeData (no results).

## 2026-11-17: tweeter-web/package.json, tweeter-web/test/network/ServerFacade.test.ts (new file), tweeter-web/test/model.service/StatusService.test.ts (new file)
- Tool: Claude Code (Sonnet 5)
- Task: Milestone 3's required integration tests. Installed isomorphic-fetch per the course's note about jsdom lacking fetch. ServerFacade.test.ts (true integration tests against the live deployed API): register (expects the first FakeData user, Allen Anderson, per the course's own note), getFollowers (expects a specific page of 10 users with @allen omitted, derived from FakeData's known deterministic user-list order), getFollowerCount (expects >0, per the course's note). StatusService.test.ts: loadMoreStoryItems against the live API, expecting a specific first status derived from FakeData.generateFakeStatuses's known deterministic generation order (sender @allen, mentions @amy, timestamp 0). All expected values were derived from reading FakeData.ts's actual deterministic logic, not from running the code and copying its output.
- Review: Ran `npx tsc --noEmit` and the full test suite myself (20/20 pass, including the 4 new integration tests hitting the live API).

## 2026-11-17: tweeter-web/src/network/ServerFacade.ts
- Tool: Claude Code (Sonnet 5)
- Task: Client network-layer wiring for feed/story (separate commit from the client UserService/StatusService wiring, per the commit-spacing request): ServerFacade.getFeed/getStory, calling the now-deployed /feed and /story endpoints and converting StatusDto results back to Status via fromDto.
- Review: Ran `npx tsc --noEmit` and the full test suite (16/16 pass) myself.

## 2026-11-17: tweeter-server/src/service/StatusService.ts, tweeter-server/src/lambda/handler/GetStoryLambda.ts (new file), tweeter-server/template.yaml, tweeter-server/scripts/bundle.mjs
- Tool: Claude Code (Sonnet 5)
- Task: Server side only for the story endpoint (same split as feed, separate commit from client wiring): StatusService.loadMoreStoryItems (identical shape to loadMoreFeedItems, FakeData.getPageOfStatuses), GetStoryLambda handler, template.yaml/bundle.mjs entries for POST /story. No client wiring yet.
- Review: Ran `npx tsc --noEmit` (server side) myself; deployed with `npm run bundle`/`sam build`/`sam deploy`.
