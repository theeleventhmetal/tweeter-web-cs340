// AI-assisted: see AI-ATTRIBUTION.md
import "isomorphic-fetch";
import { PostStatusPresenter, PostStatusView } from "../../src/presenter/PostStatusPresenter";
import { ServerFacade } from "../../src/network/ServerFacade";
import { anything, instance, mock, verify, when } from "@typestrong/ts-mockito";

// True integration test (Milestone 4B's required new automated test): logs
// in a real user, posts a status through the real Presenter (its
// constructor-created StatusService is NOT mocked, unlike
// PostStatusPresenter.test.ts's pure unit test, so this hits the live
// deployed API end-to-end), confirms the success message was displayed,
// then reads the story back directly via ServerFacade to confirm the
// status was correctly appended.
describe("PostStatusPresenter integration tests", () => {
  const serverFacade = new ServerFacade();

  it("posts a status and appends it to the user's story", async () => {
    const alias = `@poststatustest${Date.now()}${Math.floor(Math.random() * 1000)}`;

    const [user, authToken] = await serverFacade.register({
      firstName: "Post",
      lastName: "StatusTest",
      alias,
      password: "password",
      userImageBytesBase64: "",
      imageFileExtension: "png",
    });

    const mockView = mock<PostStatusView>();
    when(mockView.displayInfoMessage(anything(), 0)).thenReturn("posting-id");

    const postStatusPresenter = new PostStatusPresenter(instance(mockView));

    const post = "Hello from the Milestone 4B integration test";
    const beforeTimestamp = Date.now();

    await postStatusPresenter.submitPost(post, authToken, user);

    verify(mockView.displayInfoMessage("Status posted!", 2000)).once();
    verify(mockView.displayErrorMessage(anything())).never();

    const [items, hasMore] = await serverFacade.getStory({
      authToken: authToken.toDto(),
      userAlias: alias,
      pageSize: 10,
      lastItem: null,
    });

    expect(items.length).toBe(1);
    expect(hasMore).toBe(false);
    expect(items[0].post).toBe(post);
    expect(items[0].user.alias).toBe(alias);
    expect(Math.abs(items[0].timestamp - beforeTimestamp)).toBeLessThan(5000);
  }, 20000);
});
