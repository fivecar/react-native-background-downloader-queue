import {
  BeginHandler,
  completeHandler,
  createDownloadTask,
  DoneHandler,
  DoneHandlerParams,
  DownloadTask,
  ErrorHandler,
  ErrorHandlerParams,
  getExistingDownloadTasks,
  ProgressHandler,
} from "@fivecar/react-native-background-downloader";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  addEventListener,
  fetch,
  NetInfoState,
  NetInfoStateType,
} from "@react-native-community/netinfo";
import { mock } from "jest-mock-extended";
import KVFS from "key-value-file-system";
import { Platform } from "react-native";
import RNFS, { exists, readdir, stat, unlink } from "react-native-fs";
import DownloadQueue, { DownloadQueueHandlers } from "../src";

jest.mock("@react-native-async-storage/async-storage", () => {
  const store: { [key: string]: string } = {};
  return {
    getItem: jest.fn((key: string) => Promise.resolve(store[key])),
    getAllKeys: jest.fn(() => Promise.resolve(Object.keys(store))),
    multiGet: jest.fn((keys: string[]) =>
      Promise.resolve(keys.map(key => [key, store[key]]))
    ),
    setItem: jest.fn((key: string, value: string) => {
      store[key] = value;
    }),
    multiSet: jest.fn((keyValuePairs: string[][]) => {
      keyValuePairs.forEach(([key, value]) => (store[key] = value));
    }),
    multiRemove: jest.fn((keys: string[]) => {
      keys.forEach(key => delete store[key]);
    }),
  };
});

// Not sure why putting this in /__mocks__ doesn't work, when things like
// react-native-fs do. Spent too long researching it.
jest.mock("@fivecar/react-native-background-downloader", () => {
  return {
    getExistingDownloadTasks: jest.fn(() => []),
    createDownloadTask: jest.fn(() => ({})),
    completeHandler: jest.fn(),
    DownloadTaskState: {
      DOWNLOADING: "DOWNLOADING",
      PAUSED: "PAUSED",
      DONE: "DONE",
      FAILED: "FAILED",
      STOPPED: "STOPPED",
    },
  };
});

jest.mock("react-native-fs", () => {
  return {
    mkdir: jest.fn(),
    moveFile: jest.fn(),
    copyFile: jest.fn(),
    pathForBundle: jest.fn(),
    pathForGroup: jest.fn(),
    getFSInfo: jest.fn(),
    getAllExternalFilesDirs: jest.fn(),
    unlink: jest.fn(),
    exists: jest.fn(() => false),
    stopDownload: jest.fn(),
    resumeDownload: jest.fn(),
    isResumable: jest.fn(),
    stopUpload: jest.fn(),
    completeHandlerIOS: jest.fn(),
    readDir: jest.fn(),
    readDirAssets: jest.fn(),
    existsAssets: jest.fn(),
    readdir: jest.fn(() => []),
    setReadable: jest.fn(),
    stat: jest.fn(),
    readFile: jest.fn(),
    read: jest.fn(),
    readFileAssets: jest.fn(),
    hash: jest.fn(),
    copyFileAssets: jest.fn(),
    copyFileAssetsIOS: jest.fn(),
    copyAssetsVideoIOS: jest.fn(),
    writeFile: jest.fn(),
    appendFile: jest.fn(),
    write: jest.fn(),
    downloadFile: jest.fn(),
    uploadFiles: jest.fn(),
    touch: jest.fn(),
    MainBundlePath: jest.fn(),
    CachesDirectoryPath: jest.fn(),
    DocumentDirectoryPath: "/usr/fake/myDocs",
    ExternalDirectoryPath: jest.fn(),
    ExternalStorageDirectoryPath: jest.fn(),
    TemporaryDirectoryPath: jest.fn(),
    LibraryDirectoryPath: jest.fn(),
    PicturesDirectoryPath: jest.fn(),
    RNFSFileTypeRegular: jest.fn(),
  };
});

jest.mock("react-native", () => ({
  Platform: {
    OS: "ios",
  },
}));

jest.useFakeTimers();
jest.spyOn(global, "setTimeout");

jest.setTimeout(12341234);

interface TaskWithHandlers extends DownloadTask {
  _begin?: BeginHandler;
  _progress?: ProgressHandler;
  _done?: DoneHandler;
  _error?: ErrorHandler;
}

const kvfs = new KVFS(AsyncStorage, "DownloadQueue");

// When jest advances fake timers, the async pending queue isn't flushed. Thus
// your expects will run before the async code that's executed by any timer
// actually finishes. Await this function to ensure that all async code fired
// by timers actually is flushed.
// https://github.com/facebook/jest/issues/2157#issuecomment-1272503136
async function advanceThroughNextTimersAndPromises() {
  jest.advanceTimersToNextTimer();
  await flushPromises();
}

// Lets pending promise continuations run, e.g. work a sync listener kicked off.
async function flushPromises() {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  await new Promise(jest.requireActual("timers").setImmediate);
}

function createBasicTask(): TaskWithHandlers {
  const baseTask = mock<TaskWithHandlers>();
  return Object.assign(baseTask, {
    id: "foo",
    // iOS doesn't report a destination for existing tasks; Android does.
    destination: undefined,
    begin: jest.fn(() => baseTask),
    progress: jest.fn(() => baseTask),
    done: jest.fn(() => baseTask),
    error: jest.fn(() => baseTask),
    resume: jest.fn(() => baseTask),
    pause: jest.fn(() => baseTask),
    stop: jest.fn(() => baseTask),
    start: jest.fn(() => baseTask),
  });
}

let task = createBasicTask();

// Makes createDownloadTask hand out a separate task per download, keyed by the
// spec's id, the way the real downloader does. Returns the tasks created so far.
function mockTaskPerDownload(): TaskWithHandlers[] {
  const created: TaskWithHandlers[] = [];

  (createDownloadTask as jest.Mock).mockImplementation(
    (spec: { id: string }) => {
      const newTask = Object.assign(createBasicTask(), {
        id: spec.id,
        state: "PENDING",
      });

      created.push(newTask);
      return newTask;
    }
  );
  return created;
}

// The queue's done and error handlers return a promise of their work, though
// the downloader types every handler as returning void. Tests await it.
type QueueHandler<H extends (params: never) => void> = Parameters<H>[0] extends
  | DoneHandlerParams
  | ErrorHandlerParams
  ? (...params: Parameters<H>) => Promise<void>
  : H;

// The handler a task was given for one of its callbacks.
function handlerOf<H extends (params: never) => void>(
  fn: unknown
): QueueHandler<H> {
  return (fn as jest.Mock<TaskWithHandlers, [QueueHandler<H>]>).mock
    .calls[0][0];
}

const SPEC_FOO = {
  id: "foo",
  url: "http://foo.com/a.mp3",
  path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
};

async function expectPublicsToFail(queue: DownloadQueue) {
  await expect(queue.addUrl("whatevs")).rejects.toThrow();
  await expect(queue.removeUrl("whatevs")).rejects.toThrow();
  await expect(queue.setQueue([])).rejects.toThrow();
  await expect(queue.getQueueStatus()).rejects.toThrow();
  await expect(queue.pauseAll()).rejects.toThrow();
  await expect(queue.resumeAll()).rejects.toThrow();
  await expect(queue.getAvailableUrl("whatevs")).rejects.toThrow();
  await expect(queue.getStatus("whatevs")).rejects.toThrow();
  await expect(queue.setActiveNetworkTypes(["boo"])).rejects.toThrow();
}

let netInfoHandler: (state: NetInfoState) => void;

jest.mock("@react-native-community/netinfo", () => ({
  addEventListener: jest.fn(handler => {
    netInfoHandler = handler;
    return jest.fn();
  }),
  fetch: jest.fn(() => Promise.resolve({ isConnected: true, type: "wifi" })),
}));

function urlToPath(url: string): string {
  return new URL(url).pathname;
}

describe("DownloadQueue", () => {
  beforeEach(() => {
    // restore a few commonly-used functions between tests to avoid unexpected
    // side effects
    task = createBasicTask();

    (exists as jest.Mock).mockReturnValue(false);
    (readdir as jest.Mock).mockReturnValue([]);
    (unlink as jest.Mock).mockImplementation(() => Promise.resolve());
    (stat as jest.Mock).mockReturnValue({ size: 8675309 });

    (createDownloadTask as jest.Mock).mockReturnValue(task);
    (getExistingDownloadTasks as jest.Mock).mockReturnValue([]);
  });

  afterEach(async () => {
    await kvfs.rmAllForce();
    jest.clearAllTimers();
    jest.clearAllMocks();
  });

  describe("Initialization", () => {
    it("should throw when uninitialized", async () => {
      await expectPublicsToFail(new DownloadQueue());
    });

    it("initializes when nothing's going on", async () => {
      const queue = new DownloadQueue();

      await expect(queue.init({ domain: "mydomain" })).resolves.not.toThrow();
    });

    it("should initialize with defaults", async () => {
      const queue = new DownloadQueue();

      await queue.init();
    });

    it("doesn't double-initialize", async () => {
      const queue = new DownloadQueue();

      await queue.init({ domain: "mydomain" });
      await expect(queue.init({ domain: "mydomain" })).rejects.toThrow();
    });

    it("initializes ok without download dir", async () => {
      // The first time a user runs, readdir will throw because our download
      // directory hasn't been created. We should handle that.
      (readdir as jest.Mock).mockImplementation(() => {
        throw new Error("dir not found!");
      });

      const queue = new DownloadQueue();

      await expect(queue.init({ domain: "mydomain" })).resolves.not.toThrow();
    });

    it("deletes files without specs and extensions upon init", async () => {
      const queue = new DownloadQueue();

      (readdir as jest.Mock).mockImplementation(() => ["foo", "bar"]);
      await queue.init({ domain: "mydomain" });
      expect(unlink).toHaveBeenNthCalledWith(
        1,
        `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`
      );
      expect(unlink).toHaveBeenNthCalledWith(
        2,
        `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/bar`
      );
      expect(unlink).toHaveBeenCalledTimes(2);
    });

    it("deletes files without specs but with extensions upon init", async () => {
      const queue = new DownloadQueue();

      (readdir as jest.Mock).mockImplementation(() => ["foo.mp3", "bar.dat"]);
      await queue.init({ domain: "mydomain" });
      expect(unlink).toHaveBeenNthCalledWith(
        1,
        `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo.mp3`
      );
      expect(unlink).toHaveBeenNthCalledWith(
        2,
        `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/bar.dat`
      );
      expect(unlink).toHaveBeenCalledTimes(2);
    });

    it("doesn't delete files without extensions that have specs on init", async () => {
      const queue = new DownloadQueue();

      (readdir as jest.Mock).mockImplementation(() => ["foo", "bar"]);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain" });
      expect(unlink).toHaveBeenCalledWith(
        expect.stringMatching(
          `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/bar`
        )
      );
      expect(unlink).toHaveBeenCalledTimes(1);
    });

    it("doesn't delete files with extensions that have specs on init", async () => {
      const queue = new DownloadQueue();

      (readdir as jest.Mock).mockImplementation(() => ["foo.mp3", "bar.mp3"]);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo.mp3`,
        createTime: Date.now() - 1000,
      });
      // urlToPath keeps the download at foo.mp3. Without it, the unfinished
      // spec would download to "foo" and foo.mp3 would really be orphaned.
      await queue.init({ domain: "mydomain", urlToPath });
      expect(unlink).toHaveBeenCalledWith(
        expect.stringMatching(
          `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/bar.mp3`
        )
      );
      expect(unlink).toHaveBeenCalledTimes(1);
    });

    it("deletes files that share a spec's id but not its filename", async () => {
      const queue = new DownloadQueue();
      const dir = `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain`;

      (readdir as jest.Mock).mockReturnValue(["foo.mp3", "foo", "foo.dat"]);
      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${dir}/foo.mp3`,
        createTime: Date.now() - 1000,
        finished: true,
      });
      await queue.init({ domain: "mydomain", urlToPath });

      expect(unlink).toHaveBeenCalledWith(`${dir}/foo`);
      expect(unlink).toHaveBeenCalledWith(`${dir}/foo.dat`);
      expect(unlink).toHaveBeenCalledTimes(2);
    });

    it("deletes a partial download left under an old extension", async () => {
      const queue = new DownloadQueue();
      const dir = `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain`;

      // urlToPath used to give ".dat" for this URL and now gives ".mp3", so
      // start() downloads to foo.mp3 and nothing owns foo.dat anymore.
      (readdir as jest.Mock).mockReturnValue(["foo.dat"]);
      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${dir}/foo.dat`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", urlToPath });

      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({ id: "foo", destination: `${dir}/foo.mp3` })
      );
      expect(unlink).toHaveBeenCalledWith(`${dir}/foo.dat`);
      expect(unlink).not.toHaveBeenCalledWith(`${dir}/foo.mp3`);
    });

    it("still inits when deleting an orphaned file fails", async () => {
      const queue = new DownloadQueue();

      (readdir as jest.Mock).mockReturnValue(["foo.mp3"]);
      (unlink as jest.Mock).mockRejectedValueOnce(new Error("already gone"));

      await expect(queue.init({ domain: "mydomain" })).resolves.not.toThrow();
      expect(unlink).toHaveBeenCalledTimes(1);
    });

    it("removes duplicate specs with the same URLs", async () => {
      const queue = new DownloadQueue();

      (readdir as jest.Mock).mockImplementation(() => [
        "foo.mp3",
        "bar.mp3",
        "foo.mp3",
      ]);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo.mp3`,
        createTime: Date.now() - 1000,
      });
      await kvfs.write("/mydomain/boo", {
        id: "boo",
        url: "http://foo.com/b.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/boo.mp3`,
        createTime: Date.now() - 1000,
      });
      await kvfs.write("/mydomain/foo2", {
        id: "foo2",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo.mp3`,
        createTime: Date.now() - 800,
      });
      expect((await kvfs.readMulti("/mydomain/*")).length).toEqual(3);

      await queue.init({ domain: "mydomain" });
      const specs = await kvfs.readMulti("/mydomain/*");

      expect(specs.length).toEqual(2);
      expect(
        specs.some(
          spec => "id" in spec && (spec as { id?: string }).id === "foo2"
        )
      ).toBeFalsy();
    });

    it("revives still-downloading specs from previous launches", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
      };

      task.state = "DOWNLOADING";
      task.bytesTotal = 8675309;
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", handlers });

      // Since the queue is active, a revived DOWNLOADING task shouldn't be
      // paused or resumed -- it's just left running.
      expect(task.pause).not.toHaveBeenCalled();
      expect(task.resume).not.toHaveBeenCalled();
      expect(handlers.onBegin).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        task.bytesTotal
      );
      expect(createDownloadTask).not.toHaveBeenCalled();
    });

    it("resumes revived paused specs when the queue is active", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
      };

      task.state = "PAUSED";
      task.bytesTotal = 8675309;
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", handlers });

      // Since the queue is active, a revived PAUSED task must be resumed --
      // otherwise it would stay paused forever.
      expect(task.resume).toHaveBeenCalled();
      expect(task.pause).not.toHaveBeenCalled();
      expect(handlers.onBegin).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        task.bytesTotal
      );
      expect(createDownloadTask).not.toHaveBeenCalled();
    });

    it("leaves revived paused specs paused when init'd inactive", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
      };

      task.state = "PAUSED";
      task.bytesTotal = 8675309;
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", handlers, startActive: false });

      // When init'd inactive, a revived PAUSED task is already paused and must
      // be left alone.
      expect(task.resume).not.toHaveBeenCalled();
      expect(task.pause).not.toHaveBeenCalled();
      expect(handlers.onBegin).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        task.bytesTotal
      );
      expect(createDownloadTask).not.toHaveBeenCalled();
    });

    it("doesn't resume revived paused specs when the network forbids downloads", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
      };

      task.state = "PAUSED";
      task.bytesTotal = 8675309;
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      // We're on cellular, but the queue is wifi-only. init() must evaluate the
      // network gate before reviving tasks, so a revived PAUSED task is not
      // resumed onto metered data.
      (fetch as jest.Mock).mockResolvedValueOnce({
        isConnected: true,
        type: "cellular",
      });

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({
        domain: "mydomain",
        handlers,
        activeNetworkTypes: ["wifi"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });

      expect(task.resume).not.toHaveBeenCalled();
      expect(createDownloadTask).not.toHaveBeenCalled();
    });

    it("stops revived downloading specs when the network forbids downloads, and restarts them once allowed", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
      };
      const created = mockTaskPerDownload();

      task.state = "DOWNLOADING";
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);
      (fetch as jest.Mock).mockResolvedValueOnce({
        isConnected: true,
        type: "cellular",
      });

      await kvfs.write("/mydomain/foo", {
        ...SPEC_FOO,
        createTime: Date.now() - 1000,
      });
      await queue.init({
        domain: "mydomain",
        handlers,
        activeNetworkTypes: ["wifi"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });

      // It's stopped rather than paused, so it can't be left stalled without
      // resume data. The spec stays pending.
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(task.pause).not.toHaveBeenCalled();
      expect(handlers.onBegin).not.toHaveBeenCalled();
      expect(created).toHaveLength(0);

      netInfoHandler({
        ...mock<NetInfoState>(),
        isConnected: true,
        type: "wifi" as NetInfoStateType.wifi,
      } as NetInfoState);
      expect(created).toHaveLength(1);
      expect(created[0].id).toBe("foo");
      expect(created[0].start).toHaveBeenCalledTimes(1);
    });

    it("revives done specs from previous launches", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onDone: jest.fn(),
      };

      task.state = "DONE";
      task.bytesTotal = 8675309;
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);
      (exists as jest.Mock).mockReturnValue(true);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", handlers });

      // Because it's done downloading, we don't expect resume()
      expect(task.resume).not.toHaveBeenCalled();
      expect(handlers.onBegin).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        task.bytesTotal
      );
      expect(handlers.onDone).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`
      );
      expect(createDownloadTask).not.toHaveBeenCalled();
    });

    it("revives done specs from previous launches with missing files", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onDone: jest.fn(),
      };

      task.state = "DONE";
      task.bytesTotal = 8675309;
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);
      (exists as jest.Mock).mockReturnValue(false);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", handlers });

      // Because it's done downloading, we don't expect resume()
      expect(task.resume).not.toHaveBeenCalled();
      expect(handlers.onBegin).not.toHaveBeenCalled();
      expect(handlers.onDone).not.toHaveBeenCalled();
      expect(createDownloadTask).toHaveBeenCalledTimes(1);
    });

    it("replaces done tasks with missing files instead of tracking both", async () => {
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      task.state = "DONE";
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);
      (exists as jest.Mock).mockReturnValue(false);

      await kvfs.write("/mydomain/foo", {
        ...SPEC_FOO,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain" });

      expect(created).toHaveLength(1);
      // The new task reuses the id, so the old one must be stopped first.
      expect((task.stop as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        (createDownloadTask as jest.Mock).mock.invocationCallOrder[0]
      );

      // Only the new task is tracked: pausing stops it, not the old one again.
      await queue.pauseAll();
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(created[0].stop).toHaveBeenCalledTimes(1);
    });

    it("restarts stopped specs from previous launches", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onDone: jest.fn(),
      };

      task.state = "STOPPED";
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", handlers });

      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(task.start).toHaveBeenCalledTimes(1);
      expect(task.resume).not.toHaveBeenCalled();
      expect(handlers.onDone).not.toHaveBeenCalled();
      // The new task reuses the id, so the old one must be stopped first, or
      // stopping it would cancel the new download instead.
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect((task.stop as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        (task.start as jest.Mock).mock.invocationCallOrder[0]
      );
    });

    it("leaves stopped specs from previous launches pending when init'd inactive", async () => {
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      task.state = "STOPPED";
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        ...SPEC_FOO,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", startActive: false });

      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(created).toHaveLength(0);

      await queue.resumeAll();
      expect(created).toHaveLength(1);
      expect(created[0].start).toHaveBeenCalledTimes(1);
    });

    it("doesn't retry failed specs from previous launches until active", async () => {
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      task.state = "FAILED";
      task.errorCode = 503;
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        ...SPEC_FOO,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", startActive: false });
      expect(jest.getTimerCount()).toBe(0);

      // The retry timer, not resumeAll(), restarts errored specs.
      await queue.resumeAll();
      expect(jest.getTimerCount()).toBe(1);
      expect(created).toHaveLength(0);

      await advanceThroughNextTimersAndPromises();
      expect(created).toHaveLength(1);

      await queue.terminate(); // Don't leave timers floating after this test
    });

    it("should call onDone for already-finished specs with existing tasks", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onDone: jest.fn(),
      };

      task.state = "STOPPED";
      task.bytesTotal = 8675309;
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);
      (exists as jest.Mock).mockReturnValue(true);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
        finished: true,
      });
      await queue.init({ domain: "mydomain", handlers });

      // Should not restart download for finished specs
      expect(createDownloadTask).not.toHaveBeenCalled();
      expect(task.resume).not.toHaveBeenCalled();

      // Should call handlers for the finished spec
      expect(handlers.onBegin).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        task.bytesTotal
      );
      expect(handlers.onDone).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`
      );
    });

    it("should not call onDone for lazy-deleted finished specs with existing tasks", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onDone: jest.fn(),
      };

      task.state = "PAUSED"; // Use PAUSED so isTaskDownloading returns true
      task.bytesTotal = 8675309;
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);
      (exists as jest.Mock).mockReturnValue(true);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: -(Date.now() + 1000), // Lazy delete
        finished: true,
      });
      await queue.init({ domain: "mydomain", handlers });

      // Should stop the task since it's downloading/paused
      expect(task.stop).toHaveBeenCalled();

      // Should not call handlers for lazy-deleted specs
      expect(handlers.onBegin).not.toHaveBeenCalled();
      expect(handlers.onDone).not.toHaveBeenCalled();

      // Should not restart download
      expect(createDownloadTask).not.toHaveBeenCalled();
    });

    it("restarts specs that failed while the app was closed at once, without an error", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onDone: jest.fn(),
        onError: jest.fn(),
      };

      task.state = "FAILED";
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });

      await queue.init({ domain: "mydomain", handlers });

      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(task.start).toHaveBeenCalledTimes(1);
      expect(task.resume).not.toHaveBeenCalled();
      expect(handlers.onDone).not.toHaveBeenCalled();
      expect(handlers.onError).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toEqual(0); // It doesn't wait for a retry
    });

    it("doesn't retry failed specs from previous launches whose url is gone", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = { onError: jest.fn() };

      task.state = "FAILED";
      task.errorCode = 410;
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", handlers });

      expect(handlers.onError).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        "unknown error while backgrounded",
        { httpStatus: 410, permanent: true }
      );
      expect(jest.getTimerCount()).toEqual(0);
      await queue.pauseAll();
      await queue.resumeAll();
      expect(createDownloadTask).not.toHaveBeenCalled();
    });

    it("stops tasks from previous launches without specs if they're still going", async () => {
      const queue = new DownloadQueue();

      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await queue.init({ domain: "mydomain" });
      expect(task.stop).not.toHaveBeenCalled();

      await queue.terminate();
      task.state = "PAUSED";
      await queue.init({ domain: "mydomain" });
      expect(task.stop).toHaveBeenCalledTimes(1);

      await queue.terminate();
      task.state = "DOWNLOADING";
      await queue.init({ domain: "mydomain" });
      expect(task.stop).toHaveBeenCalledTimes(2);
    });

    it("stops lazy-deleted tasks from previous launches", async () => {
      const queue = new DownloadQueue();

      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);
      await kvfs.write("/mydomain/foo", {
        id: task.id,
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: -(Date.now() + 300000), // simulate lazy-delete
      });

      task.state = "DOWNLOADING";
      await queue.init({ domain: "mydomain" });

      expect(task.stop).toHaveBeenCalledTimes(1);
      // Should also delete partially-downloaded file
      expect(unlink).toHaveBeenCalledTimes(1);
    });

    it("starts downloads for unfinished specs without tasks", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockReturnValue(task);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain" });
      expect(task.resume).not.toHaveBeenCalled();

      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({ id: "foo" })
      );
      expect(task.start).toHaveBeenCalledTimes(1);
    });

    // This can happen in cases of TestFlight / XCode installs, somehow, where
    // the disk no longer holds files, and yet your specs load just fine (as
    // "finished").
    it("starts downloads for 'finished' specs without tasks and files", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockReturnValue(task);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
        finished: true,
      });
      await queue.init({ domain: "mydomain" });
      expect(task.resume).not.toHaveBeenCalled();

      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({ id: "foo" })
      );
    });

    it("doesn't start downloads for 'finished' specs", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockReturnValue(task);
      (exists as jest.Mock).mockImplementation(() => true);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
        finished: true,
      });
      await queue.init({ domain: "mydomain" });

      // This test protects against a regression. We used to restart downloads
      // even for finished specs.
      expect(task.resume).not.toHaveBeenCalled();
      expect(createDownloadTask).not.toHaveBeenCalled();
    });

    it("doesn't start downloads for lazy-deleted specs", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockReturnValue(task);
      (exists as jest.Mock).mockImplementation(() => true);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: -(Date.now() + 1000), // Delete one second into future
        finished: false, // Force the issue by simulating a half-downloaded file
      });
      await queue.init({ domain: "mydomain" });

      // This test protects against a regression. We used to restart downloads
      // even for finished specs.
      expect(task.resume).not.toHaveBeenCalled();
      expect(createDownloadTask).not.toHaveBeenCalled();
    });

    it("should call onDone for already-finished specs without tasks", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onDone: jest.fn(),
      };

      (exists as jest.Mock).mockImplementation(() => true);
      (stat as jest.Mock).mockReturnValue({ size: 8675309 });

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
        finished: true,
      });

      await queue.init({ domain: "mydomain", handlers });

      // Should not start a new download for finished specs
      expect(createDownloadTask).not.toHaveBeenCalled();

      // Should call handlers for the finished spec
      expect(handlers.onBegin).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        8675309
      );
      expect(handlers.onDone).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`
      );
    });

    it("should restart download if finished spec has missing file", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onDone: jest.fn(),
      };

      (exists as jest.Mock).mockImplementation(() => true);
      (stat as jest.Mock).mockImplementation(() => {
        throw new Error("File not found");
      });

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
        finished: true,
      });

      await queue.init({ domain: "mydomain", handlers });

      // Should restart download since file is missing
      expect(createDownloadTask).toHaveBeenCalledTimes(1);

      // Should not call handlers yet since file is missing
      expect(handlers.onBegin).not.toHaveBeenCalled();
      expect(handlers.onDone).not.toHaveBeenCalled();
    });

    describe("after the home directory moves", () => {
      // iOS can give the app a new home directory when a new build is
      // installed over an old one (e.g. a TestFlight or App Store update). The
      // files move with it, but specs from the previous install still hold
      // absolute paths into the old directory.
      const oldDocs =
        "/var/mobile/Containers/Data/Application/868B2492-0000-4000-8000-000000000000/Documents";
      const oldPath = `${oldDocs}/DownloadQueue/mydomain/foo.mp3`;
      const newPath = `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo.mp3`;

      afterEach(() => {
        jest.restoreAllMocks();
      });

      function makeHandlers(): DownloadQueueHandlers {
        return { onBegin: jest.fn(), onDone: jest.fn() };
      }

      function givenFileOnlyInNewHome() {
        (exists as jest.Mock).mockImplementation(path => path === newPath);
        (readdir as jest.Mock).mockReturnValue(["foo.mp3"]);
      }

      async function writeOldSpec(extra: Record<string, unknown> = {}) {
        await kvfs.write("/mydomain/foo", {
          id: "foo",
          url: "http://foo.com/a.mp3",
          path: oldPath,
          createTime: Date.now() - 1000,
          finished: true,
          ...extra,
        });
      }

      it("doesn't re-download or delete finished files", async () => {
        const queue = new DownloadQueue();
        const handlers = makeHandlers();

        givenFileOnlyInNewHome();
        await writeOldSpec();

        await queue.init({ domain: "mydomain", handlers, urlToPath });

        expect(createDownloadTask).not.toHaveBeenCalled();
        expect(unlink).not.toHaveBeenCalled();
        expect(stat).toHaveBeenCalledWith(newPath);
        expect(handlers.onBegin).toHaveBeenCalledWith(
          "http://foo.com/a.mp3",
          8675309
        );
        expect(handlers.onDone).toHaveBeenCalledWith(
          "http://foo.com/a.mp3",
          newPath
        );
        expect(await queue.getAvailableUrl("http://foo.com/a.mp3")).toBe(
          newPath
        );
        expect(await queue.getStatus("http://foo.com/a.mp3")).toEqual({
          url: "http://foo.com/a.mp3",
          path: newPath,
          complete: true,
        });

        // The fixed path is persisted, and the spec is still finished.
        expect(await kvfs.read("/mydomain/foo")).toEqual(
          expect.objectContaining({ path: newPath, finished: true })
        );
      });

      it("keeps the stored extension even if urlToPath isn't passed", async () => {
        const queue = new DownloadQueue();

        givenFileOnlyInNewHome();
        await writeOldSpec();

        await queue.init({ domain: "mydomain" });

        expect(createDownloadTask).not.toHaveBeenCalled();
        expect(unlink).not.toHaveBeenCalled();
        expect(await queue.getAvailableUrl("http://foo.com/a.mp3")).toBe(
          newPath
        );
      });

      it("resumes unfinished downloads in the new directory", async () => {
        const queue = new DownloadQueue();

        await writeOldSpec({ finished: false });
        await queue.init({ domain: "mydomain", urlToPath });

        expect(createDownloadTask).toHaveBeenCalledTimes(1);
        expect(createDownloadTask).toHaveBeenCalledWith(
          expect.objectContaining({ id: "foo", destination: newPath })
        );
      });

      it("re-downloads when the file is really gone", async () => {
        const queue = new DownloadQueue();
        const handlers = makeHandlers();

        (exists as jest.Mock).mockReturnValue(false);
        await writeOldSpec();
        await queue.init({ domain: "mydomain", handlers, urlToPath });

        expect(createDownloadTask).toHaveBeenCalledWith(
          expect.objectContaining({ id: "foo", destination: newPath })
        );
        expect(handlers.onDone).not.toHaveBeenCalled();
      });

      it("revives done tasks whose files moved", async () => {
        const queue = new DownloadQueue();
        const handlers = makeHandlers();

        task.state = "DONE";
        task.bytesTotal = 8675309;
        (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);
        givenFileOnlyInNewHome();
        await writeOldSpec({ finished: false });

        await queue.init({ domain: "mydomain", handlers, urlToPath });

        expect(createDownloadTask).not.toHaveBeenCalled();
        expect(handlers.onDone).toHaveBeenCalledWith(
          "http://foo.com/a.mp3",
          newPath
        );
      });

      it("revives in-flight tasks with the new path", async () => {
        const queue = new DownloadQueue();
        const handlers = makeHandlers();

        task.state = "DOWNLOADING";
        task.bytesTotal = 8675309;
        task.done = jest.fn((handler: DoneHandler) => {
          task._done = handler;
          return task;
        });
        (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);
        (readdir as jest.Mock).mockReturnValue(["foo.mp3"]);
        await writeOldSpec({ finished: false });

        await queue.init({ domain: "mydomain", handlers, urlToPath });

        expect(createDownloadTask).not.toHaveBeenCalled();
        expect(unlink).not.toHaveBeenCalled();
        expect(handlers.onBegin).toHaveBeenCalledWith(
          "http://foo.com/a.mp3",
          8675309
        );

        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, @typescript-eslint/await-thenable
        await task._done!({
          location: "whatever",
          bytesDownloaded: 8675309,
          bytesTotal: 8675309,
        });
        expect(handlers.onDone).toHaveBeenCalledWith(
          "http://foo.com/a.mp3",
          newPath
        );
        expect(await kvfs.read("/mydomain/foo")).toEqual(
          expect.objectContaining({ path: newPath, finished: true })
        );
      });

      it("follows a revived task's destination over the stored path", async () => {
        const queue = new DownloadQueue();
        const handlers = makeHandlers();
        const staleSpecPath = `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo.dat`;

        // Android reports where an existing task writes. Here start() had
        // moved the spec to foo.mp3, but saving that path was lost, so the
        // stored spec still says foo.dat.
        task.state = "DOWNLOADING";
        task.bytesTotal = 8675309;
        Object.assign(task, { destination: oldPath });
        task.done = jest.fn((handler: DoneHandler) => {
          task._done = handler;
          return task;
        });
        (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);
        (readdir as jest.Mock).mockReturnValue(["foo.mp3"]);
        await writeOldSpec({ finished: false, path: staleSpecPath });

        await queue.init({ domain: "mydomain", handlers, urlToPath });

        expect(createDownloadTask).not.toHaveBeenCalled();
        expect(unlink).not.toHaveBeenCalled();
        expect(await kvfs.read("/mydomain/foo")).toEqual(
          expect.objectContaining({ path: newPath })
        );

        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, @typescript-eslint/await-thenable
        await task._done!({
          location: "whatever",
          bytesDownloaded: 8675309,
          bytesTotal: 8675309,
        });
        expect(handlers.onDone).toHaveBeenCalledWith(
          "http://foo.com/a.mp3",
          newPath
        );
      });

      it("still inits if saving the new path fails", async () => {
        const queue = new DownloadQueue();

        givenFileOnlyInNewHome();
        await writeOldSpec();

        jest
          .spyOn(KVFS.prototype, "write")
          .mockRejectedValueOnce(new Error("disk full"));

        await expect(
          queue.init({ domain: "mydomain", urlToPath })
        ).resolves.not.toThrow();
        expect(createDownloadTask).not.toHaveBeenCalled();
        expect(await queue.getAvailableUrl("http://foo.com/a.mp3")).toBe(
          newPath
        );
      });

      it("deletes lazy-deleted files from the new directory", async () => {
        const queue = new DownloadQueue();
        const deleteTime = Date.now() + 1000;

        givenFileOnlyInNewHome();
        await writeOldSpec({ createTime: -deleteTime });

        await queue.init({ domain: "mydomain", urlToPath });
        expect(unlink).not.toHaveBeenCalled();

        await advanceThroughNextTimersAndPromises();
        expect(unlink).toHaveBeenCalledWith(newPath);
        expect(unlink).not.toHaveBeenCalledWith(oldPath);
      });

      it("falls back to a fresh path when the stored one isn't ours", async () => {
        const queue = new DownloadQueue();

        givenFileOnlyInNewHome();
        await kvfs.write("/mydomain/foo", {
          id: "foo",
          url: "http://foo.com/a.mp3",
          createTime: Date.now() - 1000,
          finished: true,
        });
        await kvfs.write("/mydomain/bar", {
          id: "bar",
          url: "http://bar.com/b.mp3",
          path: `${oldDocs}/somewhere/else.mp3`,
          createTime: Date.now() - 1000,
          finished: false,
        });

        await queue.init({ domain: "mydomain", urlToPath });

        expect(await queue.getAvailableUrl("http://foo.com/a.mp3")).toBe(
          newPath
        );
        expect(createDownloadTask).toHaveBeenCalledTimes(1);
        expect(createDownloadTask).toHaveBeenCalledWith(
          expect.objectContaining({
            id: "bar",
            destination: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/bar.mp3`,
          })
        );
        expect(unlink).not.toHaveBeenCalled();
      });

      it("doesn't rewrite specs whose paths are already current", async () => {
        const queue = new DownloadQueue();

        (exists as jest.Mock).mockReturnValue(true);
        await kvfs.write("/mydomain/foo", {
          id: "foo",
          url: "http://foo.com/a.mp3",
          path: newPath,
          createTime: Date.now() - 1000,
          finished: true,
        });
        const writeSpy = jest.spyOn(KVFS.prototype, "write");

        await queue.init({ domain: "mydomain", urlToPath });

        expect(writeSpy).not.toHaveBeenCalled();
      });
    });

    it("enforces netInfo callbacks when activeNetworkTypes is passed", async () => {
      const queue = new DownloadQueue();

      await expect(
        queue.init({ domain: "mydomain", activeNetworkTypes: ["wifi"] })
      ).rejects.toThrow();
    });

    it("enforces netInfoFetchState when netInfoAddEventListener is passed", async () => {
      const queue = new DownloadQueue();

      await expect(
        queue.init({
          domain: "mydomain",
          netInfoAddEventListener: addEventListener,
        })
      ).rejects.toThrow();
    });
  });

  describe("Termination", () => {
    it("should stop all active tasks", async () => {
      const queue = new DownloadQueue();

      task.state = "DOWNLOADING";
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain" });
      // We assume that the downloader won't need to be resumed on a task that
      // it already says is downloading.
      expect(task.resume).not.toHaveBeenCalled();
      expect(task.stop).not.toHaveBeenCalled();

      await queue.terminate();
      expect(task.stop).toHaveBeenCalled();
    });

    it("should restart tasks after terminate/re-init", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
      };

      task.state = "DOWNLOADING";
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/foo`,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", handlers });
      expect(handlers.onBegin).toHaveBeenCalledTimes(1);

      await queue.terminate();
      expect(task.stop).toHaveBeenCalled();

      await queue.init({ domain: "mydomain", handlers });
      expect(handlers.onBegin).toHaveBeenCalledTimes(2);
    });

    it("should refuse to work without re-init", async () => {
      const queue = new DownloadQueue();

      await queue.init({ domain: "mydomain" });
      await queue.terminate();

      await expectPublicsToFail(queue);

      await queue.init({ domain: "mydomain" });
      await expect(queue.addUrl("http://foo.com/a.mp3")).resolves.not.toThrow();
    });
  });

  describe("Adding", () => {
    it("deletes the old file when a revived download moves to a new extension", async () => {
      const queue = new DownloadQueue();
      const dir = `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain`;

      // An unfinished, lazy-deleted spec saved back when urlToPath gave ".dat".
      await kvfs.write("/mydomain/foo", {
        id: "foo",
        url: "http://foo.com/a.mp3",
        path: `${dir}/foo.dat`,
        createTime: -(Date.now() + 10000),
        finished: false,
      });
      await queue.init({ domain: "mydomain", urlToPath });
      expect(unlink).not.toHaveBeenCalled();

      await queue.addUrl("http://foo.com/a.mp3");

      expect(unlink).toHaveBeenCalledWith(`${dir}/foo.dat`);
      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({ id: "foo", destination: `${dir}/foo.mp3` })
      );
    });

    it("should add a url while preserving its extension", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) =>
          Object.assign(task, {
            id: spec.id,
          })
      );

      await queue.init({ domain: "mydomain", urlToPath });
      await queue.addUrl("http://foo.com/a.mp3");
      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "http://foo.com/a.mp3",
          destination: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/${task.id}.mp3`,
        })
      );
      expect(task.start).toHaveBeenCalledTimes(1);
    });

    it("should add a url without an extension", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) =>
          Object.assign(task, {
            id: spec.id,
          })
      );

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a");
      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "http://foo.com/a",
          destination: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/${task.id}`,
        })
      );

      await queue.terminate();
      await queue.init({ domain: "mydomain", urlToPath });
      (createDownloadTask as jest.Mock).mockClear(); // Clear out revival of prev url
      await queue.addUrl("http://foo.com/a.mp3");
      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "http://foo.com/a.mp3",
          destination: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/${task.id}.mp3`,
        })
      );
      (createDownloadTask as jest.Mock).mockClear();
      // This tests whether paths/extensions are dealt with properly when a url
      // ends in a slash.
      await queue.addUrl("http://foo.com/abc/");
      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "http://foo.com/abc/",
          destination: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/${task.id}`,
        })
      );
      (createDownloadTask as jest.Mock).mockClear();
      // Tests whether paths/extensions with terminating periods are handled
      await queue.addUrl("http://foo.com/a/bc.");
      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "http://foo.com/a/bc.",
          destination: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/${task.id}`,
        })
      );
      (createDownloadTask as jest.Mock).mockClear();
      // Tests whether paths with no extensions are handled when urlToPath is
      // given by caller
      await queue.addUrl("http://foo.com/a/bc");
      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "http://foo.com/a/bc",
          destination: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/${task.id}`,
        })
      );

      // Now make sure termination clears out the urlPath callback
      await queue.terminate();
      await queue.init({ domain: "mydomain" });
      (createDownloadTask as jest.Mock).mockClear(); // Clear out revival of prev url
      await queue.addUrl("http://foo.com/b.mp3");
      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "http://foo.com/b.mp3",
          destination: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/${task.id}`,
        })
      );
    });

    it("shouldn't add the same url twice", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockReturnValue(task);

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://foo.com/a.mp3");
      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(task.start).toHaveBeenCalledTimes(1);
    });

    it("should revive added url upon relaunch", async () => {
      const queue = new DownloadQueue();
      let assignedId = "tbd";

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) => {
          assignedId = spec.id;
          return task;
        }
      );

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(task.resume).not.toHaveBeenCalled();

      (getExistingDownloadTasks as jest.Mock).mockReturnValue([
        Object.assign(task, {
          id: assignedId,
        }),
      ]);

      task.state = "PAUSED";

      // Pretend app got launched again by using another queue
      const relaunchQueue = new DownloadQueue();

      await relaunchQueue.init({ domain: "mydomain" });
      // Revival should reattach to the existing task rather than starting a
      // new download. Since the relaunched queue is active, a revived PAUSED
      // task is resumed so it doesn't stay stuck.
      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(task.resume).toHaveBeenCalled();
    });

    it("should keep a revived downloading url running when relaunched inactive", async () => {
      const queue = new DownloadQueue();
      let assignedId = "tbd";

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) => {
          assignedId = spec.id;
          return task;
        }
      );

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(task.resume).not.toHaveBeenCalled();

      (getExistingDownloadTasks as jest.Mock).mockReturnValue([
        Object.assign(task, {
          id: assignedId,
        }),
      ]);

      // startActive === false only defers starting new downloads. One the OS
      // is already running is left alone: pausing it may never resume.
      task.state = "DOWNLOADING";

      // Pretend app got launched again by using another queue
      const relaunchQueue = new DownloadQueue();

      await relaunchQueue.init({ domain: "mydomain", startActive: false });
      expect(task.pause).not.toHaveBeenCalled();
      expect(task.stop).not.toHaveBeenCalled();
      expect(task.resume).not.toHaveBeenCalled();
      expect(createDownloadTask).toHaveBeenCalledTimes(1);
    });

    it("shouldn't re-download revived spec if file already downloaded", async () => {
      const queue = new DownloadQueue();
      let doner: DoneHandler | undefined;

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }): TaskWithHandlers => {
          return Object.assign(task, {
            id: spec.id,
            done: (handler: DoneHandler) => {
              doner = handler;
              return task;
            },
          });
        }
      );
      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(task.resume).not.toHaveBeenCalled();

      (exists as jest.Mock).mockImplementation(() => true);

      await queue.removeUrl("http://foo.com/a.mp3", 0);
      await queue.addUrl("http://foo.com/a.mp3");

      expect(exists).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledTimes(2); // Because it hadn't finished

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      doner!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });
      await queue.removeUrl("http://foo.com/a.mp3", 0);
      await queue.addUrl("http://foo.com/a.mp3");

      // Now that it's been downloaded, removing it for next launch and
      // re-adding it shouldn't retrigger a download.
      expect(createDownloadTask).toHaveBeenCalledTimes(2);
    });

    it("shouldn't re-download revived spec on relaunch if file already downloaded", async () => {
      const queue = new DownloadQueue();
      let assignedId = "tbd";

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) => {
          assignedId = spec.id;
          return task;
        }
      );
      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(task.resume).not.toHaveBeenCalled();

      await queue.removeUrl("http://foo.com/a.mp3");

      (getExistingDownloadTasks as jest.Mock).mockReturnValue([
        {
          ...task,
          id: assignedId,
        },
      ]);
      (readdir as jest.Mock).mockReturnValue([assignedId]);

      // Pretend app got launched again by using another queue
      const relaunchQueue = new DownloadQueue();

      await relaunchQueue.init({ domain: "mydomain" });
      expect(createDownloadTask).toHaveBeenCalledTimes(1); // Just the first time only
    });
  });

  describe("Removing", () => {
    it("should remove a url", async () => {
      const queue = new DownloadQueue();
      let assignedId = "tbd";

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) => {
          assignedId = spec.id;
          return {
            ...task,
            id: assignedId,
          };
        }
      );

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(AsyncStorage.setItem).toHaveBeenCalledWith(
        "DownloadQueue/mydomain/" + assignedId,
        expect.anything()
      );

      await queue.removeUrl("http://foo.com/a.mp3");
      expect(unlink).toHaveBeenCalledTimes(1);

      expect(AsyncStorage.multiRemove).toHaveBeenCalledWith([
        "DownloadQueue/mydomain/" + assignedId,
      ]);
    });

    it("should double-remove a url without side effects", async () => {
      const queue = new DownloadQueue();
      let assignedId = "tbd";

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) => {
          assignedId = spec.id;
          return {
            ...task,
            id: assignedId,
          };
        }
      );

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(AsyncStorage.setItem).toHaveBeenCalledWith(
        "DownloadQueue/mydomain/" + assignedId,
        expect.anything()
      );

      await queue.removeUrl("http://foo.com/a.mp3");
      await queue.removeUrl("http://foo.com/a.mp3");
      expect(unlink).toHaveBeenCalledTimes(1);
      expect(task.stop).toHaveBeenCalledTimes(1);

      expect(AsyncStorage.multiRemove).toHaveBeenCalledWith([
        "DownloadQueue/mydomain/" + assignedId,
      ]);
      expect(AsyncStorage.multiRemove).toHaveBeenCalledTimes(1);
    });
  });

  describe("setQueue", () => {
    it("should update a queue with deletion and insertion", async () => {
      const queue = new DownloadQueue();
      const idMap: { [key: string]: string } = {};

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string; url: string }) => {
          idMap[spec.url] = spec.id;
          return {
            ...task,
            id: spec.id,
          };
        }
      );

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://boo.com/a.mp3");
      await queue.addUrl("http://moo.com/a.mp3");

      await queue.setQueue([
        "http://foo.com/a.mp3",
        "http://moo.com/a.mp3",
        "http://shoo.com/a.mp3",
      ]);

      expect(unlink).toHaveBeenCalledTimes(1);
      expect(AsyncStorage.multiRemove).toHaveBeenCalledWith([
        "DownloadQueue/mydomain/" + idMap["http://boo.com/a.mp3"],
      ]);
      expect(AsyncStorage.multiRemove).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({ url: "http://shoo.com/a.mp3" })
      );
      expect(createDownloadTask).toHaveBeenCalledTimes(4);
    });
  });

  describe("Getting queue status", () => {
    it("should return status on a single file", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string; url: string }): Partial<TaskWithHandlers> =>
          spec.url === "http://boo.com/a.mp3"
            ? Object.assign(task, {
                ...task,
                id: spec.id,
                done: jest.fn((handler: DoneHandler) => {
                  task._done = handler;
                  return task;
                }),
              })
            : task
      );
      (exists as jest.Mock).mockReturnValue(true);

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://boo.com/a.mp3");

      const res = await queue.getStatus("http://foo.com/a.mp3");
      expect(res).toEqual(
        expect.objectContaining({
          url: "http://foo.com/a.mp3",
          complete: false,
        })
      );

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });
      const resBoo = await queue.getStatus("http://boo.com/a.mp3");
      expect(resBoo).toEqual(
        expect.objectContaining({ url: "http://boo.com/a.mp3", complete: true })
      );
    });

    it("should return the same status as a single or a group", async () => {
      const queue = new DownloadQueue();

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      const res = await queue.getStatus("http://foo.com/a.mp3");
      expect(res).toEqual(
        expect.objectContaining({
          url: "http://foo.com/a.mp3",
          complete: false,
        })
      );

      const arrRes = await queue.getQueueStatus();
      expect(arrRes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            url: "http://foo.com/a.mp3",
            complete: false,
          }),
        ])
      );
    });

    it("should not return status on a single lazy-deleted file", async () => {
      const queue = new DownloadQueue();

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.removeUrl("http://foo.com/a.mp3", Date.now() + 3000);

      const res = await queue.getStatus("http://foo.com/a.mp3");
      expect(res).toEqual(null);
    });

    it("should return yet-to-be downloaded files", async () => {
      const queue = new DownloadQueue();

      await queue.init({ domain: "mydomain" });
      await queue.setQueue([
        "http://foo.com/a.mp3",
        "http://moo.com/a.mp3",
        "http://boo.com/a.mp3",
      ]);
      const res = await queue.getQueueStatus();
      expect(res).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            url: "http://foo.com/a.mp3",
            complete: false,
          }),
          expect.objectContaining({
            url: "http://boo.com/a.mp3",
            complete: false,
          }),
          expect.objectContaining({
            url: "http://moo.com/a.mp3",
            complete: false,
          }),
        ])
      );
      expect(res.length).toEqual(3);
    });

    it("should return downloaded files", async () => {
      const queue = new DownloadQueue();
      const idMap: { [url: string]: TaskWithHandlers } = {};

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string; url: string }): Partial<TaskWithHandlers> => {
          const baseTask = mock<TaskWithHandlers>();

          idMap[spec.url] = Object.assign(baseTask, {
            ...baseTask,
            id: spec.id,
            begin: jest.fn(() => baseTask),
            progress: jest.fn(() => baseTask),
            done: jest.fn((handler: DoneHandler) => {
              baseTask._done = handler;
              return baseTask;
            }),
            error: jest.fn(() => baseTask),
          });
          return idMap[spec.url];
        }
      );
      (exists as jest.Mock).mockReturnValue(true);

      await queue.init({ domain: "mydomain" });
      await queue.setQueue([
        "http://foo.com/a.mp3",
        "http://moo.com/a.mp3",
        "http://boo.com/a.mp3",
      ]);

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      idMap["http://foo.com/a.mp3"]._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      idMap["http://boo.com/a.mp3"]._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });

      const res = await queue.getQueueStatus();
      expect(res).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            url: "http://foo.com/a.mp3",
            complete: true,
          }),
          expect.objectContaining({
            url: "http://boo.com/a.mp3",
            complete: true,
          }),
          expect.objectContaining({
            url: "http://moo.com/a.mp3",
            complete: false,
          }),
        ])
      );
      expect(res.length).toEqual(3);
    });

    it("should not return lazy-deleted files", async () => {
      const queue = new DownloadQueue();
      const idMap: { [url: string]: TaskWithHandlers } = {};

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string; url: string }): Partial<TaskWithHandlers> => {
          const baseTask = mock<TaskWithHandlers>();

          idMap[spec.url] = Object.assign(baseTask, {
            ...baseTask,
            id: spec.id,
            begin: jest.fn(() => baseTask),
            progress: jest.fn(() => baseTask),
            done: jest.fn((handler: DoneHandler) => {
              baseTask._done = handler;
              return baseTask;
            }),
            error: jest.fn(() => baseTask),
          });
          return idMap[spec.url];
        }
      );
      (exists as jest.Mock).mockReturnValue(true);

      await queue.init({ domain: "mydomain" });
      await queue.setQueue([
        "http://foo.com/a.mp3",
        "http://moo.com/a.mp3",
        "http://boo.com/a.mp3",
      ]);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      idMap["http://foo.com/a.mp3"]._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      idMap["http://boo.com/a.mp3"]._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });
      await queue.removeUrl("http://boo.com/a.mp3");

      const res = await queue.getQueueStatus();
      expect(res).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            url: "http://foo.com/a.mp3",
            complete: true,
          }),
          expect.objectContaining({
            url: "http://moo.com/a.mp3",
            complete: false,
          }),
        ])
      );
      expect(res.length).toEqual(2);
    });
  });

  describe("Lazy deletion", () => {
    it("should not immediately delete lazy-deletions", async () => {
      const queue = new DownloadQueue();

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.removeUrl("http://foo.com/a.mp3", 0);

      expect(unlink).toHaveBeenCalledTimes(0);
      expect(AsyncStorage.multiRemove).toHaveBeenCalledTimes(0);
    });

    it("should delete only next-init lazy deletions during init", async () => {
      const queue = new DownloadQueue();
      let assignedId = "tbd";

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string; url: string }) => {
          if (spec.url === "http://foo.com/a.mp3") {
            assignedId = spec.id;
          }
          return {
            ...task,
            id: spec.id,
          };
        }
      );
      expect(jest.getTimerCount()).toEqual(0);

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://boo.com/a.mp3");
      await queue.removeUrl("http://foo.com/a.mp3", 0);
      await queue.removeUrl("http://boo.com/a.mp3", Date.now() + 30000);

      const nextLaunchQueue = new DownloadQueue();

      await nextLaunchQueue.init({ domain: "mydomain" });
      expect(AsyncStorage.multiRemove).toHaveBeenCalledTimes(1);
      expect(AsyncStorage.multiRemove).toHaveBeenCalledWith([
        `DownloadQueue/mydomain/${assignedId}`,
      ]);

      jest.runAllTimers(); // Or else the test hangs on boo!
    });

    it("should delete lazy deletions on time", async () => {
      const queue = new DownloadQueue();
      const urlsToIds: { [url: string]: string } = {
        "http://foo.com/a.mp3": "foo",
        "http://boo.com/a.mp3": "boo",
        "http://moo.com/a.mp3": "moo",
      };

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string; url: string }) => {
          urlsToIds[spec.url] = spec.id;
          return {
            ...task,
            id: spec.id,
          };
        }
      );

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://boo.com/a.mp3");
      await queue.addUrl("http://moo.com/a.mp3");

      await queue.removeUrl("http://foo.com/a.mp3", 0);
      expect(jest.getTimerCount()).toEqual(0);

      await queue.removeUrl("http://boo.com/a.mp3", Date.now() + 30000);
      await queue.removeUrl("http://moo.com/a.mp3", Date.now() + 180000);

      expect(AsyncStorage.multiRemove).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toEqual(2);

      await advanceThroughNextTimersAndPromises();
      expect(jest.getTimerCount()).toEqual(1);
      expect(AsyncStorage.multiRemove).toHaveBeenCalledWith([
        `DownloadQueue/mydomain/${urlsToIds["http://boo.com/a.mp3"]}`,
      ]);
      expect(AsyncStorage.multiRemove).toHaveBeenCalledTimes(1);
      expect(unlink).toHaveBeenCalledTimes(1);
      expect(unlink).toHaveBeenCalledWith(
        expect.stringMatching(
          `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/${urlsToIds["http://boo.com/a.mp3"]}`
        )
      );
      expect(jest.getTimerCount()).toEqual(1);

      await advanceThroughNextTimersAndPromises();
      expect(jest.getTimerCount()).toEqual(0);
      expect(AsyncStorage.multiRemove).toHaveBeenCalledTimes(2);
      expect(AsyncStorage.multiRemove).toHaveBeenCalledWith([
        `DownloadQueue/mydomain/${urlsToIds["http://moo.com/a.mp3"]}`,
      ]);
      expect(unlink).toHaveBeenCalledTimes(2);
      expect(unlink).toHaveBeenCalledWith(
        expect.stringMatching(
          `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/${urlsToIds["http://moo.com/a.mp3"]}`
        )
      );
    });

    it("should revive re-added lazy-deletions", async () => {
      const queue = new DownloadQueue();

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(createDownloadTask).toHaveBeenCalledTimes(1);

      await queue.removeUrl("http://foo.com/a.mp3", 0);

      expect(unlink).toHaveBeenCalledTimes(0);
      expect(AsyncStorage.multiRemove).toHaveBeenCalledTimes(0);

      await queue.addUrl("http://foo.com/a.mp3");
      expect(createDownloadTask).toHaveBeenCalledTimes(2);
    });

    it("should send notifications for revived lazy-deletions", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onDone: jest.fn(),
      };

      Object.assign(task, {
        id: "foo",
        begin: jest.fn(handler => {
          task._begin = handler;
          return task;
        }),
        done: jest.fn(handler => {
          task._done = handler;
          return task;
        }),
      });

      (exists as jest.Mock).mockResolvedValue(true);

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._begin!({ expectedBytes: 42, headers: {} });
      expect(handlers.onBegin).toHaveBeenCalledTimes(1);

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, @typescript-eslint/await-thenable
      await task._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });
      expect(handlers.onDone).toHaveBeenCalledTimes(1);

      await queue.removeUrl("http://foo.com/a.mp3", 0);
      await queue.addUrl("http://foo.com/a.mp3");

      // When we re-add a lazy-deleted download that was already downloaded,
      // we expect to get notifications for begin/done again.
      expect(handlers.onBegin).toHaveBeenCalledTimes(2);
      expect(handlers.onDone).toHaveBeenCalledTimes(2);
    });
  });

  describe("Pause / resume", () => {
    it("should leave added urls pending while inactive, and start them on resumeAll", async () => {
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain", startActive: false });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://boo.com/a.mp3");

      // Nothing is started (and then paused) while inactive.
      expect(createDownloadTask).not.toHaveBeenCalled();

      await queue.resumeAll();
      expect(created).toHaveLength(2);
      created.forEach(t => {
        expect(t.start).toHaveBeenCalledTimes(1);
        expect(t.pause).not.toHaveBeenCalled();
      });
    });

    it("should keep a revived downloading task running while inactive", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onProgress: jest.fn(),
      };
      const created = mockTaskPerDownload();

      task.state = "DOWNLOADING";
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        ...SPEC_FOO,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", handlers, startActive: false });
      expect(handlers.onBegin).toHaveBeenCalledTimes(1);

      // Its callbacks still reach the client, and nothing pauses it.
      const [[progresser]] = (
        task.progress as jest.Mock<TaskWithHandlers, [ProgressHandler]>
      ).mock.calls;

      progresser({ bytesDownloaded: 100, bytesTotal: 1000 });
      expect(handlers.onProgress).toHaveBeenCalledWith(
        SPEC_FOO.url,
        0.1,
        100,
        1000
      );
      expect(task.pause).not.toHaveBeenCalled();
      expect(task.stop).not.toHaveBeenCalled();

      await queue.addUrl("http://boo.com/a.mp3");
      expect(created).toHaveLength(0);

      // resumeAll() starts the pending url, but leaves the running task alone.
      await queue.resumeAll();
      expect(created).toHaveLength(1);
      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({ url: "http://boo.com/a.mp3" })
      );
      expect(task.resume).not.toHaveBeenCalled();
      expect(task.stop).not.toHaveBeenCalled();
    });

    it("should resume a revived paused task on resumeAll", async () => {
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      task.state = "PAUSED";
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);

      await kvfs.write("/mydomain/foo", {
        ...SPEC_FOO,
        createTime: Date.now() - 1000,
      });
      await queue.init({ domain: "mydomain", startActive: false });
      expect(task.resume).not.toHaveBeenCalled();
      expect(task.pause).not.toHaveBeenCalled();

      await queue.resumeAll();
      // It's a real suspended task, so it's resumed rather than restarted.
      expect(task.resume).toHaveBeenCalledTimes(1);
      expect(created).toHaveLength(0);
    });

    it("should stop/restart everything when asked", async () => {
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://boo.com/a.mp3");
      await queue.addUrl("http://moo.com/a.mp3");
      expect(created).toHaveLength(3);

      // Stopped, not paused: a pause without resume data never resumes.
      await queue.pauseAll();
      created.forEach(t => {
        expect(t.stop).toHaveBeenCalledTimes(1);
        expect(t.pause).not.toHaveBeenCalled();
      });

      await queue.resumeAll();
      expect(created).toHaveLength(6);
      expect(new Set(created.slice(3).map(t => t.id))).toEqual(
        new Set(created.slice(0, 3).map(t => t.id))
      );
      created.forEach(t => expect(t.resume).not.toHaveBeenCalled());
    });

    it("should be idempotent when resuming twice", async () => {
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain", startActive: false });
      await queue.addUrl("http://foo.com/a.mp3");

      await queue.resumeAll();
      created[0].state = "DOWNLOADING";
      await queue.resumeAll();

      expect(created).toHaveLength(1);
      expect(created[0].start).toHaveBeenCalledTimes(1);
      expect(created[0].resume).not.toHaveBeenCalled();
    });

    it("should not start urls removed while pending", async () => {
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain", startActive: false });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://boo.com/a.mp3");
      await queue.addUrl("http://moo.com/a.mp3");
      await queue.removeUrl("http://foo.com/a.mp3");
      await queue.removeUrl("http://boo.com/a.mp3", Date.now() + 60000);

      await queue.resumeAll();
      expect(created).toHaveLength(1);

      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining({ url: "http://moo.com/a.mp3" })
      );

      await queue.terminate(); // Don't leave the lazy-delete timer floating
    });
  });

  describe("Responding to network connectivity changes", () => {
    function createNetState(isConnected: boolean): NetInfoState {
      return isConnected
        ? {
            ...mock<NetInfoState>(),
            isConnected,
            isInternetReachable: true,
            details: { isConnectionExpensive: false },
            type: "other" as NetInfoStateType.other,
          }
        : {
            ...mock<NetInfoState>(),
            isConnected: false,
            type: "none" as NetInfoStateType.none,
            isInternetReachable: false,
            details: null,
          };
    }

    beforeEach(() => {
      // One url per test, so the shared task just takes on the spec's id.
      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) => Object.assign(task, { id: spec.id })
      );
    });

    it("should ignore network state when unasked", async () => {
      const queue = new DownloadQueue();

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(task.resume).not.toHaveBeenCalled();
      expect(task.pause).not.toHaveBeenCalled();
    });

    function createTypeState(type: string): NetInfoState {
      return {
        ...createNetState(type !== "none"),
        type: type as NetInfoStateType,
      } as NetInfoState;
    }

    it("should keep downloading through offline when all types are allowed", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = { onAutoPauseChange: jest.fn() };

      await queue.init({
        domain: "mydomain",
        handlers,
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      await queue.addUrl("http://foo.com/a.mp3");
      expect(createDownloadTask).toHaveBeenCalledTimes(1);

      // The native downloader waits out lost connectivity, so offline neither
      // stops the task nor restarts it when the connection comes back.
      netInfoHandler(createNetState(false));
      expect(task.stop).not.toHaveBeenCalled();
      expect(task.pause).not.toHaveBeenCalled();

      netInfoHandler(createNetState(true));
      await flushPromises();
      expect(task.stop).not.toHaveBeenCalled();
      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(task.start).toHaveBeenCalledTimes(1);
      expect(handlers.onAutoPauseChange).not.toHaveBeenCalled();
    });

    it("should stop when offline with activeNetworkTypes, and restart once allowed", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = { onAutoPauseChange: jest.fn() };

      await queue.init({
        domain: "mydomain",
        handlers,
        activeNetworkTypes: ["wifi"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      await queue.addUrl("http://foo.com/a.mp3");
      expect(createDownloadTask).toHaveBeenCalledTimes(1);

      // Offline closes a restricted gate: the next connection might be
      // cellular while the app is suspended and can't stop the task.
      netInfoHandler(createTypeState("none"));
      await flushPromises();
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(handlers.onAutoPauseChange).toHaveBeenLastCalledWith(true, "none");

      netInfoHandler(createTypeState("cellular"));
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledTimes(1);

      netInfoHandler(createTypeState("wifi"));
      await flushPromises();
      expect(createDownloadTask).toHaveBeenCalledTimes(2);
      expect(task.start).toHaveBeenCalledTimes(2);
      expect(handlers.onAutoPauseChange).toHaveBeenLastCalledWith(
        false,
        "wifi"
      );
      expect(handlers.onAutoPauseChange).toHaveBeenCalledTimes(2);
    });

    it("should notify gate changes in order while tasks are still stopping", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = { onAutoPauseChange: jest.fn() };
      let finishStop!: () => void;

      await queue.init({
        domain: "mydomain",
        handlers,
        activeNetworkTypes: ["wifi"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      await queue.addUrl("http://foo.com/a.mp3");
      (task.stop as jest.Mock).mockReturnValue(
        new Promise<void>(resolve => (finishStop = resolve))
      );

      // The gate reopens while the first change is still awaiting the stop.
      netInfoHandler(createTypeState("cellular"));
      netInfoHandler(createTypeState("wifi"));
      finishStop();
      await flushPromises();

      expect((handlers.onAutoPauseChange as jest.Mock).mock.calls).toEqual([
        [true, "cellular"],
        [false, "wifi"],
      ]);
      expect(createDownloadTask).toHaveBeenCalledTimes(2);
    });

    it("should start downloads when init()ed offline with all types allowed", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = { onAutoPauseChange: jest.fn() };

      (fetch as jest.Mock).mockResolvedValueOnce(createNetState(false));
      await queue.init({
        domain: "mydomain",
        handlers,
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(task.start).toHaveBeenCalledTimes(1);
      expect(handlers.onAutoPauseChange).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      "should notify once during init() when the gate starts closed (startActive %s)",
      async startActive => {
        const queue = new DownloadQueue();
        const handlers: DownloadQueueHandlers = {
          onAutoPauseChange: jest.fn(),
        };

        (fetch as jest.Mock).mockResolvedValueOnce(createTypeState("cellular"));
        await queue.init({
          domain: "mydomain",
          handlers,
          activeNetworkTypes: ["wifi"],
          netInfoAddEventListener: addEventListener,
          netInfoFetchState: fetch,
          startActive,
        });

        expect((handlers.onAutoPauseChange as jest.Mock).mock.calls).toEqual([
          [true, "cellular"],
        ]);
      }
    );

    it("should accept undefined activeNetworksTypes as []", async () => {
      const queue = new DownloadQueue();
      const state = createNetState(true);

      await queue.init({
        domain: "mydomain",
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
        activeNetworkTypes: undefined,
      });
      await queue.addUrl("http://foo.com/a.mp3");
      expect(task.resume).not.toHaveBeenCalled();

      state.type = "cellular" as NetInfoStateType.cellular;
      netInfoHandler(state);
      expect(task.resume).not.toHaveBeenCalled();
      expect(task.pause).not.toHaveBeenCalled();
    });

    it("should respect the user's pause when before/after network change", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = { onAutoPauseChange: jest.fn() };
      await queue.init({
        domain: "mydomain",
        handlers,
        activeNetworkTypes: ["wifi"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      await queue.addUrl("http://foo.com/a.mp3");

      await queue.pauseAll();
      expect(task.stop).toHaveBeenCalledTimes(1);

      netInfoHandler(createTypeState("cellular"));
      expect(task.stop).toHaveBeenCalledTimes(1); // no change!
      expect(createDownloadTask).toHaveBeenCalledTimes(1);

      netInfoHandler(createTypeState("wifi"));
      await flushPromises();
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      // The gate still reports its changes, though it leaves downloads alone.
      expect((handlers.onAutoPauseChange as jest.Mock).mock.calls).toEqual([
        [true, "cellular"],
        [false, "wifi"],
      ]);

      await queue.resumeAll();
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledTimes(2);
    });

    it("should respect the user's pause when interlaced with network change", async () => {
      const queue = new DownloadQueue();
      await queue.init({
        domain: "mydomain",
        activeNetworkTypes: ["wifi"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      await queue.addUrl("http://foo.com/a.mp3");

      netInfoHandler(createTypeState("cellular"));
      expect(task.stop).toHaveBeenCalledTimes(1);

      await queue.pauseAll();
      expect(task.stop).toHaveBeenCalledTimes(1); // already stopped

      netInfoHandler(createTypeState("wifi"));
      expect(createDownloadTask).toHaveBeenCalledTimes(1);

      await queue.resumeAll();
      expect(createDownloadTask).toHaveBeenCalledTimes(2);
      expect(task.stop).toHaveBeenCalledTimes(1);
    });

    it("should respect the user's !startActive during network change", async () => {
      const queue = new DownloadQueue();

      await queue.init({
        domain: "mydomain",
        activeNetworkTypes: ["wifi"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
        startActive: false,
      });

      await queue.addUrl("http://foo.com/a.mp3");
      expect(createDownloadTask).not.toHaveBeenCalled();

      netInfoHandler(createTypeState("cellular"));
      netInfoHandler(createTypeState("wifi"));
      expect(createDownloadTask).not.toHaveBeenCalled(); // no change!

      await queue.resumeAll();
      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(task.pause).not.toHaveBeenCalled();
    });

    it("should unsubscribe when terminated", async () => {
      const queue = new DownloadQueue();
      const unsubscriber = jest.fn();
      const customAdder = jest.fn().mockImplementation(handler => {
        netInfoHandler = handler;
        return unsubscriber;
      });

      await queue.init({
        domain: "mydomain",
        netInfoAddEventListener: customAdder,
        netInfoFetchState: fetch,
      });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(customAdder).toHaveBeenCalledTimes(1);
      expect(unsubscriber).not.toHaveBeenCalled();

      await queue.terminate();
      expect(unsubscriber).toHaveBeenCalledTimes(1);
    });

    it("should ignore connection states that don't change", async () => {
      const queue = new DownloadQueue();

      await queue.init({
        domain: "mydomain",
        activeNetworkTypes: ["wifi"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(addEventListener).toHaveBeenCalledTimes(1);

      netInfoHandler(createTypeState("cellular"));
      expect(task.stop).toHaveBeenCalledTimes(1);
      netInfoHandler(createTypeState("cellular"));
      expect(task.stop).toHaveBeenCalledTimes(1); // Should be unchanged
    });

    it("should respect activeNetworkTypes", async () => {
      const queue = new DownloadQueue();

      await queue.init({
        domain: "mydomain",
        activeNetworkTypes: ["wifi", "ethernet"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      await queue.addUrl("http://foo.com/a.mp3");
      expect(task.stop).not.toHaveBeenCalled();

      const state = createNetState(true);

      state.type = "wifi" as NetInfoStateType.wifi;
      netInfoHandler(state);
      expect(task.stop).not.toHaveBeenCalled();

      state.type = "cellular" as NetInfoStateType.cellular;
      netInfoHandler(state);
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledTimes(1);

      state.type = "ethernet" as NetInfoStateType.ethernet;
      netInfoHandler(state);
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledTimes(2);
    });

    it("should not resume when activeNetworkTypes forbids it", async () => {
      const queue = new DownloadQueue();
      const state = createNetState(true);

      await queue.init({
        domain: "mydomain",
        activeNetworkTypes: ["wifi", "ethernet"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      await queue.addUrl("http://foo.com/a.mp3");

      state.type = "cellular" as NetInfoStateType.cellular;
      netInfoHandler(state);
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledTimes(1);

      await queue.pauseAll();
      expect(task.stop).toHaveBeenCalledTimes(1);

      await queue.resumeAll();
      expect(createDownloadTask).toHaveBeenCalledTimes(1);

      state.type = "ethernet" as NetInfoStateType.ethernet;
      netInfoHandler(state);
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledTimes(2);
    });

    it("should refuse to set active network types without netInfoFetchState", async () => {
      const queue = new DownloadQueue();

      await queue.init({ domain: "mydomain" });
      await expect(queue.setActiveNetworkTypes(["wifi"])).rejects.toThrow();
    });

    it("should do nothing when setting same active network types", async () => {
      const queue = new DownloadQueue();

      await queue.init({
        domain: "mydomain",
        activeNetworkTypes: ["wifi", "ethernet"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      expect(addEventListener).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);

      await queue.setActiveNetworkTypes(["ethernet", "wifi"]);
      expect(fetch).toHaveBeenCalledTimes(1); // no change

      await queue.setActiveNetworkTypes(["ethernet", "wifi", "cellular"]);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("should update activeNetworkTypes to current conditions", async () => {
      const queue = new DownloadQueue();
      const state = createNetState(true);

      await queue.init({
        domain: "mydomain",
        activeNetworkTypes: ["wifi", "ethernet"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });

      await queue.addUrl("http://foo.com/a.mp3");
      expect(task.stop).not.toHaveBeenCalled();

      state.type = "cellular" as NetInfoStateType.cellular;
      netInfoHandler(state);
      expect(task.stop).toHaveBeenCalledTimes(1);

      // It should restart now that active network types have changed
      (fetch as jest.Mock).mockResolvedValueOnce(state);
      await queue.setActiveNetworkTypes(["bebop", "cellular"]);
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledTimes(2);

      // It should have no effect now that we're back to wifi
      await queue.setActiveNetworkTypes(["ethernet", "wifi"]);
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledTimes(2);
    });

    it("retries with the same types after netInfoFetchState rejects", async () => {
      const queue = new DownloadQueue();
      const onAutoPauseChange = jest.fn();
      const cellular = createNetState(true);
      cellular.type = "cellular" as NetInfoStateType.cellular;

      (fetch as jest.Mock).mockResolvedValueOnce(cellular);
      await queue.init({
        domain: "mydomain",
        handlers: { onAutoPauseChange },
        activeNetworkTypes: ["wifi", "cellular"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });

      await queue.addUrl("http://foo.com/a.mp3");
      expect(task.stop).not.toHaveBeenCalled();

      (fetch as jest.Mock).mockRejectedValueOnce(new Error("netinfo failed"));
      await expect(queue.setActiveNetworkTypes(["wifi"])).rejects.toThrow(
        "netinfo failed"
      );
      expect(task.stop).not.toHaveBeenCalled();
      expect(onAutoPauseChange).not.toHaveBeenCalled();

      // Retrying with the same types should fetch again and close the gate.
      (fetch as jest.Mock).mockResolvedValueOnce(cellular);
      await queue.setActiveNetworkTypes(["wifi"]);
      expect(task.stop).toHaveBeenCalledTimes(1);
      expect(onAutoPauseChange).toHaveBeenCalledWith(true, "cellular");
      expect(fetch).toHaveBeenCalledTimes(3);

      // Once applied, a further identical call is a no-op again.
      await queue.setActiveNetworkTypes(["wifi"]);
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it("treats activeNetworkTypes as applied once a network event arrives after a failed fetch", async () => {
      const queue = new DownloadQueue();
      const cellular = createNetState(true);
      cellular.type = "cellular" as NetInfoStateType.cellular;

      (fetch as jest.Mock).mockResolvedValueOnce(cellular);
      await queue.init({
        domain: "mydomain",
        activeNetworkTypes: ["wifi", "cellular"],
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });

      await queue.addUrl("http://foo.com/a.mp3");
      (fetch as jest.Mock).mockRejectedValueOnce(new Error("netinfo failed"));
      await expect(queue.setActiveNetworkTypes(["wifi"])).rejects.toThrow(
        "netinfo failed"
      );

      // A network event applies the stored types.
      netInfoHandler(cellular);
      expect(task.stop).toHaveBeenCalledTimes(1);

      // Calling again with the same types now returns early.
      await queue.setActiveNetworkTypes(["wifi"]);
      expect(fetch).toHaveBeenCalledTimes(2);
    });
  });

  describe("Network rule for native tasks", () => {
    const WIFI_ONLY = ["wifi", "ethernet"];
    const UNMETERED_ONLY = {
      isAllowedOverMetered: false,
      metadata: { unmeteredOnly: true },
    };

    // Like mockTaskPerDownload(), with each task keeping its metadata, as the
    // real downloader does.
    function mockTasksWithMetadata() {
      const created: TaskWithHandlers[] = [];

      (createDownloadTask as jest.Mock).mockImplementation(
        ({ id, metadata = {} }: { id: string; metadata?: object }) => {
          const newTask = Object.assign(createBasicTask(), {
            id,
            state: "DOWNLOADING",
            metadata,
          });

          created.push(newTask);
          return newTask;
        }
      );
      return created;
    }

    function existingTask(state: string, metadata: object) {
      return Object.assign(createBasicTask(), {
        id: SPEC_FOO.id,
        state,
        metadata,
      });
    }

    async function initQueue(activeNetworkTypes: string[]) {
      const queue = new DownloadQueue();

      (fetch as jest.Mock).mockResolvedValue({ type: "wifi" });
      await queue.init({
        domain: "mydomain",
        activeNetworkTypes,
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      return queue;
    }

    beforeEach(() => {
      Platform.OS = "android";
    });

    afterEach(() => {
      Platform.OS = "ios";
    });

    it("keeps downloads off metered networks when cellular isn't allowed", async () => {
      const queue = await initQueue(WIFI_ONLY);

      await queue.addUrl(SPEC_FOO.url);

      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(createDownloadTask).toHaveBeenCalledWith(
        expect.objectContaining(UNMETERED_ONLY)
      );
    });

    it.each([
      ["no network types are given", "android", []],
      ["cellular is allowed", "android", [...WIFI_ONLY, "cellular"]],
      ["on iOS", "ios", WIFI_ONLY],
    ] as const)("passes no rule when %s", async (_, os, types) => {
      Platform.OS = os;
      const queue = await initQueue([...types]);

      await queue.addUrl(SPEC_FOO.url);

      expect(
        Object.keys((createDownloadTask as jest.Mock).mock.calls[0][0]).sort()
      ).toEqual(["destination", "id", "url"]);
    });

    it.each([
      ["forbidden", [], WIFI_ONLY, UNMETERED_ONLY],
      ["allowed", WIFI_ONLY, [], {}],
    ])(
      "restarts running downloads when cellular becomes %s",
      async (_, before, after, rule) => {
        const created = mockTasksWithMetadata();
        const queue = await initQueue(before);

        await queue.addUrl(SPEC_FOO.url);
        await queue.setActiveNetworkTypes(after);

        expect(created).toHaveLength(2);
        expect(created[0].stop).toHaveBeenCalledTimes(1);
        expect(created[1].id).toBe(created[0].id);
        expect(created[1].stop).not.toHaveBeenCalled();
        const [params] = (createDownloadTask as jest.Mock).mock.calls[1];
        expect(params.isAllowedOverMetered).toBe(
          (rule as Partial<typeof UNMETERED_ONLY>).isAllowedOverMetered
        );
      }
    );

    it("restarts the retry of a failed download at once", async () => {
      const created = mockTasksWithMetadata();
      const queue = await initQueue([]);

      await queue.addUrl(SPEC_FOO.url);
      await handlerOf<ErrorHandler>(created[0].error)({
        error: "timeout",
        errorCode: -1,
      });
      await advanceThroughNextTimersAndPromises();
      expect(created).toHaveLength(2);

      await queue.setActiveNetworkTypes(WIFI_ONLY);

      expect(created).toHaveLength(3);
      expect(created[1].stop).toHaveBeenCalledTimes(1);
      expect(created[2].metadata).toEqual(UNMETERED_ONLY.metadata);
    });

    it("waits for the old download to stop before starting the new one", async () => {
      const created = mockTasksWithMetadata();
      const queue = await initQueue([]);

      await queue.addUrl(SPEC_FOO.url);
      let finishStop: () => void = () => undefined;
      (created[0].stop as jest.Mock).mockReturnValue(
        new Promise<void>(resolve => (finishStop = resolve))
      );
      const change = queue.setActiveNetworkTypes(WIFI_ONLY);
      await flushPromises();
      expect(created).toHaveLength(1);

      finishStop();
      await change;
      expect(created).toHaveLength(2);
    });

    it("applies the rule even if the network state can't be fetched", async () => {
      const created = mockTasksWithMetadata();
      const queue = await initQueue([]);

      await queue.addUrl(SPEC_FOO.url);
      (fetch as jest.Mock).mockRejectedValueOnce(new Error("unavailable"));
      await expect(queue.setActiveNetworkTypes(WIFI_ONLY)).rejects.toThrow();

      expect(created[1].metadata).toEqual(UNMETERED_ONLY.metadata);
    });

    it("leaves running downloads alone when only other types change", async () => {
      const created = mockTasksWithMetadata();
      const queue = await initQueue(WIFI_ONLY);

      await queue.addUrl(SPEC_FOO.url);
      await queue.setActiveNetworkTypes(["wifi"]);

      expect(created).toHaveLength(1);
      expect(created[0].stop).not.toHaveBeenCalled();
    });

    it("leaves running downloads alone on iOS", async () => {
      Platform.OS = "ios";
      const created = mockTasksWithMetadata();
      const queue = await initQueue([]);

      await queue.addUrl(SPEC_FOO.url);
      await queue.setActiveNetworkTypes(WIFI_ONLY);

      expect(created).toHaveLength(1);
      expect(created[0].stop).not.toHaveBeenCalled();
    });

    it("stops downloads with the old rule while paused, and starts them on resumeAll", async () => {
      const revived = existingTask("DOWNLOADING", {});
      const created = mockTasksWithMetadata();
      const queue = new DownloadQueue();

      (getExistingDownloadTasks as jest.Mock).mockReturnValue([revived]);
      await kvfs.write("/mydomain/foo", { ...SPEC_FOO, createTime: 1 });
      (fetch as jest.Mock).mockResolvedValue({ type: "wifi" });
      await queue.init({
        domain: "mydomain",
        startActive: false,
        netInfoAddEventListener: addEventListener,
        netInfoFetchState: fetch,
      });
      expect(revived.stop).not.toHaveBeenCalled();

      await queue.setActiveNetworkTypes(WIFI_ONLY);
      expect(revived.stop).toHaveBeenCalledTimes(1);
      expect(created).toHaveLength(0);

      await queue.resumeAll();
      expect(created).toHaveLength(1);
      expect(created[0].metadata).toEqual(UNMETERED_ONLY.metadata);
    });

    it.each([
      ["DOWNLOADING", {}, WIFI_ONLY],
      ["PAUSED", {}, WIFI_ONLY],
      ["DOWNLOADING", UNMETERED_ONLY.metadata, []],
    ])(
      "restarts a revived %s task that was started with %j",
      async (state, metadata, types) => {
        const revived = existingTask(state, metadata);
        const created = mockTasksWithMetadata();

        (getExistingDownloadTasks as jest.Mock).mockReturnValue([revived]);
        await kvfs.write("/mydomain/foo", { ...SPEC_FOO, createTime: 1 });
        await initQueue(types);

        expect(revived.stop).toHaveBeenCalledTimes(1);
        expect(revived.resume).not.toHaveBeenCalled();
        expect(created).toHaveLength(1);
      }
    );

    it("keeps a revived task that was started with the current rule", async () => {
      const revived = existingTask("DOWNLOADING", UNMETERED_ONLY.metadata);

      (getExistingDownloadTasks as jest.Mock).mockReturnValue([revived]);
      await kvfs.write("/mydomain/foo", { ...SPEC_FOO, createTime: 1 });
      await initQueue(WIFI_ONLY);

      expect(revived.stop).not.toHaveBeenCalled();
      expect(createDownloadTask).not.toHaveBeenCalled();
    });
  });

  describe("Network gate during init", () => {
    // Real NetInfo calls a new listener right away with the current state.
    function addListenerReportingWifi(handler: (state: NetInfoState) => void) {
      handler({
        ...mock<NetInfoState>(),
        isConnected: true,
        type: "wifi" as NetInfoStateType.wifi,
      } as NetInfoState);
      return jest.fn();
    }

    it("starts each pending spec once when the gate opens as init() subscribes", async () => {
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      task.state = "STOPPED";
      (getExistingDownloadTasks as jest.Mock).mockReturnValue([task]);
      (fetch as jest.Mock).mockResolvedValueOnce({
        isConnected: true,
        type: "cellular",
      });
      await kvfs.write("/mydomain/foo", {
        ...SPEC_FOO,
        createTime: Date.now() - 1000,
      });
      await kvfs.write("/mydomain/boo", {
        id: "boo",
        url: "http://boo.com/a.mp3",
        path: `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/boo`,
        createTime: Date.now() - 1000,
      });

      await queue.init({
        domain: "mydomain",
        activeNetworkTypes: ["wifi"],
        netInfoAddEventListener: addListenerReportingWifi,
        netInfoFetchState: fetch,
      });

      expect(created.map(t => t.id).sort()).toEqual(["boo", "foo"]);
    });
  });

  describe("Retrying errored downloads", () => {
    it("should retry errored downloads", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) =>
          Object.assign(task, {
            id: spec.id,
            done: jest.fn((handler: DoneHandler) => {
              task._done = handler;
              return task;
            }),
            error: (handler: ErrorHandler) => {
              task._error = handler;
              return task;
            },
          })
      );
      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      expect(createDownloadTask).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._error!({ error: "something went wrong", errorCode: 500 });
      expect(jest.getTimerCount()).toBe(1); // The interval should be set

      await advanceThroughNextTimersAndPromises();
      expect(createDownloadTask).toHaveBeenCalledTimes(2); // Should have tried again

      await advanceThroughNextTimersAndPromises();
      // Previous task should still be active, so no more download() calls
      expect(createDownloadTask).toHaveBeenCalledTimes(2);

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, @typescript-eslint/await-thenable
      await task._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });
      // The interval should be cleared on successful downloads
      expect(jest.getTimerCount()).toBe(0);
    });

    it("should only use one interval despite several errors", async () => {
      const queue = new DownloadQueue();
      const doneMap: { [id: string]: DoneHandler } = {};
      const errMap: { [id: string]: ErrorHandler } = {};

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) => {
          // You need local copies to maintain different ids per object
          const localTask = createBasicTask();
          return Object.assign(localTask, {
            id: spec.id,
            done: jest.fn((handler: DoneHandler) => {
              doneMap[spec.id] = handler;
              return localTask;
            }),
            error: (handler: ErrorHandler) => {
              errMap[spec.id] = handler;
              return localTask;
            },
          });
        }
      );
      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://moo.com/a.mp3");

      expect(jest.getTimerCount()).toBe(0);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      Object.values(errMap)[0]!({
        error: "something went wrong",
        errorCode: 500,
      });
      expect(jest.getTimerCount()).toBe(1); // The interval should be set

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      Object.values(errMap)[1]!({
        error: "something else went wrong",
        errorCode: 403,
      });
      expect(jest.getTimerCount()).toBe(1);

      // Get downloads scheduled
      await advanceThroughNextTimersAndPromises();

      // Now pretend to finish one successfully.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      Object.values(doneMap)[0]!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });
      expect(jest.getTimerCount()).toBe(1); // Still need an interval the other.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      Object.values(doneMap)[1]!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });
      expect(jest.getTimerCount()).toBe(0); // Now finally done
    });

    it("should not be retrying while paused", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) =>
          Object.assign(task, {
            id: spec.id,
            error: (handler: ErrorHandler) => {
              task._error = handler;
              return task;
            },
          })
      );
      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._error!({ error: "something went wrong", errorCode: 500 });
      expect(jest.getTimerCount()).toBe(1); // The interval should be set

      await queue.pauseAll();
      expect(jest.getTimerCount()).toBe(0);

      // The retry timer, not resumeAll(), owns restarting errored urls.
      await queue.resumeAll();
      expect(jest.getTimerCount()).toBe(1);
      expect(createDownloadTask).toHaveBeenCalledTimes(1);

      await queue.terminate(); // Don't leave timers floating after this test
    });

    it("should keep retrying when resumed while a pause is still stopping", async () => {
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://boo.com/a.mp3");

      const [[errorer]] = (
        created[0].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>
      ).mock.calls;

      errorer({ error: "something went wrong", errorCode: 500 });
      expect(jest.getTimerCount()).toBe(1);

      const pausing = queue.pauseAll();

      await queue.resumeAll();
      await pausing;
      expect(jest.getTimerCount()).toBe(1);

      await queue.terminate(); // Don't leave timers floating after this test
    });

    describe("when the server says the url is gone", () => {
      it("reports HTTP 410 as permanent and doesn't retry it", async () => {
        const handlers: DownloadQueueHandlers = { onError: jest.fn() };
        const queue = new DownloadQueue();
        const created = mockTaskPerDownload();

        await queue.init({ domain: "mydomain", handlers });
        await queue.addUrl("http://foo.com/a.mp3");
        const [[errorer]] = (
          created[0].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>
        ).mock.calls;

        errorer({ error: "Gone", errorCode: 410 });

        expect(handlers.onError).toHaveBeenCalledWith(
          "http://foo.com/a.mp3",
          { error: "Gone", errorCode: 410 },
          { httpStatus: 410, permanent: true }
        );
        expect(jest.getTimerCount()).toBe(0);
        // Resuming doesn't restart it.
        await queue.pauseAll();
        await queue.resumeAll();
        expect(createDownloadTask).toHaveBeenCalledTimes(1);
        expect(await queue.getStatus("http://foo.com/a.mp3")).toEqual(
          expect.objectContaining({ complete: false })
        );
      });

      it("doesn't restart a gone url when the network gate reopens", async () => {
        const queue = new DownloadQueue();
        const created = mockTaskPerDownload();
        const typeState = (type: string) =>
          ({
            isConnected: type !== "none",
            type: type as NetInfoStateType,
          } as NetInfoState);

        await queue.init({
          domain: "mydomain",
          activeNetworkTypes: ["wifi"],
          netInfoAddEventListener: addEventListener,
          netInfoFetchState: fetch,
        });
        await queue.addUrl("http://foo.com/a.mp3");
        const [[errorer]] = (
          created[0].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>
        ).mock.calls;

        errorer({ error: "Gone", errorCode: 410 });
        netInfoHandler(typeState("cellular"));
        await flushPromises();
        netInfoHandler(typeState("wifi"));
        await flushPromises();

        expect(createDownloadTask).toHaveBeenCalledTimes(1);
      });

      it("retries a 404 once, and gives up when it repeats", async () => {
        const handlers: DownloadQueueHandlers = { onError: jest.fn() };
        const queue = new DownloadQueue();
        const created = mockTaskPerDownload();

        await queue.init({ domain: "mydomain", handlers });
        await queue.addUrl("http://foo.com/a.mp3");
        const errorerOf = (index: number) =>
          (created[index].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>)
            .mock.calls[0][0];

        errorerOf(0)({ error: "Not Found", errorCode: 404 });
        expect(handlers.onError).toHaveBeenLastCalledWith(
          "http://foo.com/a.mp3",
          { error: "Not Found", errorCode: 404 },
          { httpStatus: 404, permanent: false }
        );
        await advanceThroughNextTimersAndPromises();
        expect(createDownloadTask).toHaveBeenCalledTimes(2);

        errorerOf(1)({ error: "Not Found", errorCode: 404 });
        expect(handlers.onError).toHaveBeenLastCalledWith(
          "http://foo.com/a.mp3",
          { error: "Not Found", errorCode: 404 },
          { httpStatus: 404, permanent: true }
        );
        expect(jest.getTimerCount()).toBe(0);
        await queue.terminate();
      });

      it("counts only consecutive 404s", async () => {
        const handlers: DownloadQueueHandlers = { onError: jest.fn() };
        const queue = new DownloadQueue();
        const created = mockTaskPerDownload();

        await queue.init({ domain: "mydomain", handlers });
        await queue.addUrl("http://foo.com/a.mp3");
        const errorerOf = (index: number) =>
          (created[index].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>)
            .mock.calls[0][0];

        errorerOf(0)({ error: "Not Found", errorCode: 404 });
        await advanceThroughNextTimersAndPromises();
        errorerOf(1)({ error: "Unavailable", errorCode: 503 });
        await advanceThroughNextTimersAndPromises();
        errorerOf(2)({ error: "Not Found", errorCode: 404 });

        expect(handlers.onError).toHaveBeenLastCalledWith(
          "http://foo.com/a.mp3",
          { error: "Not Found", errorCode: 404 },
          { httpStatus: 404, permanent: false }
        );
        await queue.terminate();
      });

      it("forgets an earlier 404 after terminate() and init()", async () => {
        const handlers: DownloadQueueHandlers = { onError: jest.fn() };
        const queue = new DownloadQueue();
        const created = mockTaskPerDownload();

        await queue.init({ domain: "mydomain", handlers });
        await queue.addUrl("http://foo.com/a.mp3");
        const errorerOf = (index: number) =>
          (created[index].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>)
            .mock.calls[0][0];

        errorerOf(0)({ error: "Not Found", errorCode: 404 });
        await queue.terminate();
        await queue.init({ domain: "mydomain", handlers });
        errorerOf(1)({ error: "Not Found", errorCode: 404 });

        expect(handlers.onError).toHaveBeenLastCalledWith(
          "http://foo.com/a.mp3",
          { error: "Not Found", errorCode: 404 },
          { httpStatus: 404, permanent: false }
        );
        await queue.terminate();
      });

      it("forgets an earlier 404 once the url is removed", async () => {
        const handlers: DownloadQueueHandlers = { onError: jest.fn() };
        const queue = new DownloadQueue();
        const created = mockTaskPerDownload();

        await queue.init({ domain: "mydomain", handlers });
        await queue.addUrl("http://foo.com/a.mp3");
        const errorerOf = (index: number) =>
          (created[index].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>)
            .mock.calls[0][0];

        errorerOf(0)({ error: "Not Found", errorCode: 404 });
        await queue.removeUrl("http://foo.com/a.mp3", 0);
        await queue.addUrl("http://foo.com/a.mp3");
        errorerOf(1)({ error: "Not Found", errorCode: 404 });

        expect(handlers.onError).toHaveBeenLastCalledWith(
          "http://foo.com/a.mp3",
          { error: "Not Found", errorCode: 404 },
          { httpStatus: 404, permanent: false }
        );
        await queue.terminate();
      });

      it("tries again once the url is removed and re-added", async () => {
        const queue = new DownloadQueue();
        const created = mockTaskPerDownload();

        await queue.init({ domain: "mydomain" });
        await queue.addUrl("http://foo.com/a.mp3");
        const [[errorer]] = (
          created[0].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>
        ).mock.calls;

        errorer({ error: "Gone", errorCode: 410 });
        await queue.removeUrl("http://foo.com/a.mp3", 0);
        await queue.addUrl("http://foo.com/a.mp3");

        expect(createDownloadTask).toHaveBeenCalledTimes(2);
      });

      it("tries again on resume once the url is removed and re-added", async () => {
        const queue = new DownloadQueue();
        const created = mockTaskPerDownload();

        await queue.init({ domain: "mydomain" });
        await queue.addUrl("http://foo.com/a.mp3");
        const [[errorer]] = (
          created[0].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>
        ).mock.calls;

        errorer({ error: "Gone", errorCode: 410 });
        await queue.pauseAll();
        await queue.removeUrl("http://foo.com/a.mp3", 0);
        await queue.addUrl("http://foo.com/a.mp3");
        await queue.resumeAll();

        expect(createDownloadTask).toHaveBeenCalledTimes(2);
      });

      it("leaves a gone url alone when retrying another url", async () => {
        const queue = new DownloadQueue();
        const created = mockTaskPerDownload();

        await queue.init({ domain: "mydomain" });
        await queue.addUrl("http://foo.com/a.mp3");
        await queue.addUrl("http://foo.com/b.mp3");
        const [[errorA]] = (
          created[0].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>
        ).mock.calls;
        const [[errorB]] = (
          created[1].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>
        ).mock.calls;

        errorA({ error: "Gone", errorCode: 410 });
        errorB({ error: "Unavailable", errorCode: 503 });
        await advanceThroughNextTimersAndPromises();

        expect(createDownloadTask).toHaveBeenCalledTimes(3);
        expect(createDownloadTask).toHaveBeenLastCalledWith(
          expect.objectContaining({ url: "http://foo.com/b.mp3" })
        );
        await queue.terminate();
      });

      it("tries again after terminate() and init()", async () => {
        const queue = new DownloadQueue();
        const created = mockTaskPerDownload();

        await queue.init({ domain: "mydomain" });
        await queue.addUrl("http://foo.com/a.mp3");
        const [[errorer]] = (
          created[0].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>
        ).mock.calls;

        errorer({ error: "Gone", errorCode: 410 });
        await queue.terminate();
        await queue.init({ domain: "mydomain" });

        expect(createDownloadTask).toHaveBeenCalledTimes(2);
        await queue.terminate();
      });
    });

    it.each([
      ["a transient HTTP status", 429, { httpStatus: 429, permanent: false }],
      ["a request timeout", 408, { httpStatus: 408, permanent: false }],
      ["a non-HTTP failure", -1009, { permanent: false }],
      // DownloadManager.ERROR_INSUFFICIENT_SPACE, above the HTTP range
      ["an Android download error", 1006, { permanent: false }],
    ])("retries %s", async (_name, errorCode, info) => {
      const handlers: DownloadQueueHandlers = { onError: jest.fn() };
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");
      const [[errorer]] = (
        created[0].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>
      ).mock.calls;

      errorer({ error: "oops", errorCode });
      expect(handlers.onError).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        { error: "oops", errorCode },
        info
      );

      await advanceThroughNextTimersAndPromises();
      expect(createDownloadTask).toHaveBeenCalledTimes(2);
      await queue.terminate(); // Don't leave timers floating after this test
    });

    it("should cancel retries when terminated", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }) =>
          Object.assign(task, {
            id: spec.id,
            error: (handler: ErrorHandler) => {
              task._error = handler;
              return task;
            },
          })
      );
      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._error!({ error: "something went wrong", errorCode: 500 });
      expect(jest.getTimerCount()).toBe(1); // The interval should be set

      await queue.terminate();
      expect(jest.getTimerCount()).toBe(0); // The interval should be set
    });
  });

  describe("Utility functions", () => {
    it("should give you back a url you never added explicitly", async () => {
      const queue = new DownloadQueue();

      await queue.init({ domain: "mydomain" });
      const url = await queue.getAvailableUrl("http://foo.com/a.mp3");

      expect(url).toBe("http://foo.com/a.mp3");
    });

    it("should handle a case where spec is finished but file is missing", async () => {
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockImplementation(() =>
        Object.assign(task, {
          done: jest.fn((handler: DoneHandler) => {
            task._done = handler;
            return task;
          }),
        })
      );

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      // Mark it finished... but RNFS will say the file's not there.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, @typescript-eslint/await-thenable
      await task._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });

      const url = await queue.getAvailableUrl("http://foo.com/a.mp3");
      expect(url).toBe("http://foo.com/a.mp3");
    });

    it("should download correctly on Android as well", async () => {
      Platform.OS = "android";
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockImplementation(() =>
        Object.assign(task, {
          done: jest.fn((handler: DoneHandler) => {
            task._done = handler;
            return task;
          }),
        })
      );
      (exists as jest.Mock).mockReturnValue(true);

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, @typescript-eslint/await-thenable
      await task._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });

      const statuses = await queue.getQueueStatus();
      expect(statuses).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            url: "http://foo.com/a.mp3",
            complete: true,
          }),
        ])
      );
      Platform.OS = "ios";
    });

    it("should give the right URL depending on download status", async () => {
      const queue = new DownloadQueue();
      const fooTask = createBasicTask();
      let fooPath = "tbd";

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string; url: string; destination: string }) => {
          if (spec.url === "http://foo.com/a.mp3") {
            fooPath = spec.destination;
            return Object.assign(fooTask, {
              done: jest.fn((handler: DoneHandler) => {
                fooTask._done = handler;
                return fooTask;
              }),
            });
          }
          return {
            ...task,
            id: spec.id,
            path: spec.destination,
          };
        }
      );

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://boo.com/a.mp3");

      // Pretend we've downloaded only foo
      (exists as jest.Mock).mockImplementation(path => path === fooPath);

      const unfinishedUrl = await queue.getAvailableUrl("http://foo.com/a.mp3");

      expect(unfinishedUrl).toBe("http://foo.com/a.mp3");

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, @typescript-eslint/await-thenable
      await fooTask._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });

      const [fooU, booU] = await Promise.all([
        queue.getAvailableUrl("http://foo.com/a.mp3"),
        queue.getAvailableUrl("http://boo.com/a.mp3"),
      ]);

      expect(fooU).toBe(fooPath);
      expect(booU).toBe("http://boo.com/a.mp3");

      const restartedQueue = new DownloadQueue();

      await restartedQueue.init({ domain: "mydomain" });
      const [fooUR, statuses] = await Promise.all([
        restartedQueue.getAvailableUrl("http://foo.com/a.mp3"),
        restartedQueue.getQueueStatus(),
      ]);

      // Make sure the finished status is persisted
      expect(fooUR).toBe(fooPath);
      expect(statuses).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            url: "http://foo.com/a.mp3",
            complete: true,
          }),
        ])
      );
    });

    it("should give you back the remote url when spec is lazy-deleted", async () => {
      const queue = new DownloadQueue();
      const fooTask = createBasicTask();
      let fooPath = "tbd";

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string; url: string; destination: string }) => {
          if (spec.url === "http://foo.com/a.mp3") {
            fooPath = spec.destination;
            return Object.assign(fooTask, {
              done: jest.fn((handler: DoneHandler) => {
                fooTask._done = handler;
                return fooTask;
              }),
            });
          }
          return {
            ...task,
            id: spec.id,
            path: spec.destination,
          };
        }
      );

      await queue.init({ domain: "mydomain" });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://boo.com/a.mp3");

      // Pretend we've downloaded only foo
      (exists as jest.Mock).mockImplementation(path => path === fooPath);

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, @typescript-eslint/await-thenable
      await fooTask._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });
      await queue.removeUrl("http://foo.com/a.mp3", Date.now() + 50000);

      const [fooU, booU] = await Promise.all([
        queue.getAvailableUrl("http://foo.com/a.mp3"),
        queue.getAvailableUrl("http://boo.com/a.mp3"),
      ]);

      expect(fooU).toBe("http://foo.com/a.mp3"); // Should give us remote URL
      expect(booU).toBe("http://boo.com/a.mp3");

      const restartedQueue = new DownloadQueue();

      await restartedQueue.init({ domain: "mydomain" });
      const [fooUR, statuses] = await Promise.all([
        restartedQueue.getAvailableUrl("http://foo.com/a.mp3"),
        restartedQueue.getQueueStatus(),
      ]);

      // We should be sure that the lazy-deleted status is reported as !complete
      expect(fooUR).toBe("http://foo.com/a.mp3"); // Should give us remote URL
      expect(statuses.length).toBe(1); // only boo should be left
      expect(statuses).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            url: "http://boo.com/a.mp3",
            complete: false,
          }),
        ])
      );
    });

    it("should call handlers for all cases", async () => {
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onProgress: jest.fn(),
        onDone: jest.fn(),
        onError: jest.fn(),
      };
      const queue = new DownloadQueue();

      Object.assign(task, {
        id: "foo",
        begin: jest.fn(handler => {
          task._begin = handler;
          return task;
        }),
        progress: jest.fn(handler => {
          task._progress = handler;
          return task;
        }),
        done: jest.fn(handler => {
          task._done = handler;
          return task;
        }),
        error: jest.fn(handler => {
          task._error = handler;
          return task;
        }),
      });

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._begin!({ expectedBytes: 300, headers: {} });
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._progress!({ bytesDownloaded: 500, bytesTotal: 1000 });
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, @typescript-eslint/await-thenable
      await task._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });
      // A finished task is no longer tracked, so error on a fresh download.
      await queue.addUrl("http://foo.com/b.mp3");
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._error!({ error: "foo", errorCode: 500 });

      expect(handlers.onBegin).toHaveBeenCalledTimes(1);
      expect(handlers.onProgress).toHaveBeenCalledTimes(1);
      expect(handlers.onError).toHaveBeenCalledTimes(1);
      expect(handlers.onDone).toHaveBeenCalledTimes(1);
    });

    it("should ignore callbacks from a task restarted under the same id", async () => {
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onProgress: jest.fn(),
        onDone: jest.fn(),
        onError: jest.fn(),
      };
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      (exists as jest.Mock).mockReturnValue(true);
      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.pauseAll();
      await queue.resumeAll();
      const [oldTask, newTask] = created;

      expect(created).toHaveLength(2);
      expect(newTask.id).toBe(oldTask.id);

      handlerOf<BeginHandler>(oldTask.begin)({ expectedBytes: 1, headers: {} });
      handlerOf<ProgressHandler>(oldTask.progress)({
        bytesDownloaded: 1,
        bytesTotal: 2,
      });
      await handlerOf<DoneHandler>(oldTask.done)({
        location: "whatever",
        bytesDownloaded: 2,
        bytesTotal: 2,
      });
      await handlerOf<ErrorHandler>(oldTask.error)({
        error: "stopped",
        errorCode: -999,
      });

      expect(handlers.onBegin).not.toHaveBeenCalled();
      expect(handlers.onProgress).not.toHaveBeenCalled();
      expect(handlers.onDone).not.toHaveBeenCalled();
      expect(handlers.onError).not.toHaveBeenCalled();
      // The stale done and error are still acknowledged to iOS.
      expect(completeHandler).toHaveBeenCalledTimes(2);
      expect(await queue.getQueueStatus()).toEqual([
        expect.objectContaining({
          url: "http://foo.com/a.mp3",
          complete: false,
        }),
      ]);

      // The new task is still tracked, so its own done finishes the url once.
      await handlerOf<DoneHandler>(newTask.done)({
        location: "whatever",
        bytesDownloaded: 2,
        bytesTotal: 2,
      });
      expect(handlers.onDone).toHaveBeenCalledTimes(1);
      expect(await queue.getQueueStatus()).toEqual([
        expect.objectContaining({
          url: "http://foo.com/a.mp3",
          complete: true,
        }),
      ]);
    });

    it("should ignore errors from tasks it no longer tracks", async () => {
      const handlers: DownloadQueueHandlers = { onError: jest.fn() };
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.removeUrl("http://foo.com/a.mp3");

      const [[errorer]] = (
        created[0].error as jest.Mock<TaskWithHandlers, [ErrorHandler]>
      ).mock.calls;

      errorer({ error: "cancelled", errorCode: -999 });
      expect(handlers.onError).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it("reports fraction 0 when total size is unknown", async () => {
      const handlers: DownloadQueueHandlers = {
        onProgress: jest.fn(),
      };
      const queue = new DownloadQueue();

      Object.assign(task, {
        id: "foo",
        begin: jest.fn(handler => {
          task._begin = handler;
          return task;
        }),
        progress: jest.fn(handler => {
          task._progress = handler;
          return task;
        }),
      });

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");

      // The downloader reports bytesTotal === -1 when Content-Length is unknown.
      // We must not divide by it, which would yield a negative fraction.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._progress!({ bytesDownloaded: 420, bytesTotal: -1 });

      expect(handlers.onProgress).toHaveBeenCalledTimes(1);
      expect(handlers.onProgress).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        0,
        420,
        -1
      );
    });

    it("should call done handler with local path when finished", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onDone: jest.fn(),
      };

      let doner: DoneHandler | undefined;

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }): TaskWithHandlers => {
          return Object.assign(task, {
            id: spec.id,
            done: (handler: DoneHandler) => {
              doner = handler;
              return task;
            },
          });
        }
      );
      await queue.init({ domain: "mydomain", handlers, urlToPath });
      await queue.addUrl("http://foo.com/a.mp3");

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, @typescript-eslint/await-thenable
      await doner!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });

      expect(handlers.onDone).toHaveBeenCalledWith(
        "http://foo.com/a.mp3",
        `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/${task.id}.mp3`
      );
    });

    it("should limp along with an invalid download url", async () => {
      const queue = new DownloadQueue();
      const handlers: DownloadQueueHandlers = {
        onDone: jest.fn(),
      };

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }): TaskWithHandlers => {
          return Object.assign(task, {
            id: spec.id,
            done: (handler: DoneHandler) => {
              task._done = handler;
              return task;
            },
          });
        }
      );

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http:invalid.url");

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, @typescript-eslint/await-thenable
      await task._done!({
        location: "whatever",
        bytesDownloaded: 8675309,
        bytesTotal: 8675309,
      });

      expect(handlers.onDone).toHaveBeenCalledWith(
        "http:invalid.url",
        `${RNFS.DocumentDirectoryPath}/DownloadQueue/mydomain/${task.id}`
      );
    });

    it("should throw when a rogue task gets done", async () => {
      const handlers: DownloadQueueHandlers = {
        onDone: jest.fn(),
      };
      const queue = new DownloadQueue();
      let doner: DoneHandler;

      Object.assign(task, {
        id: "foo",
        done: jest.fn(handler => {
          doner = handler;
          return task;
        }),
      });

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.removeUrl("http://foo.com/a.mp3");

      // Normally, done() shouldn't be called by the framework after a url has
      // been removed (because removeUrl calls stop()). But we want to be extra
      // careful not to crash or falsely say it's done.
      await expect(
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        doner!({
          location: "whatever",
          bytesDownloaded: 8675309,
          bytesTotal: 8675309,
        })
      ).resolves.not.toThrow();
      expect(handlers.onDone).not.toHaveBeenCalled();
    });

    it("should not call begin/progress after a url has been removed", async () => {
      const handlers: DownloadQueueHandlers = {
        onBegin: jest.fn(),
        onProgress: jest.fn(),
        onWillRemove: jest.fn(() => Promise.resolve()),
      };
      const queue = new DownloadQueue();

      (createDownloadTask as jest.Mock).mockImplementation(
        (spec: { id: string }): TaskWithHandlers => {
          return Object.assign(task, {
            id: spec.id,
            begin: jest.fn(handler => {
              task._begin = handler;
              return task;
            }),
            progress: jest.fn(handler => {
              task._progress = handler;
              return task;
            }),
          });
        }
      );

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");

      // Drive the download to a partial progress.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._begin!({ expectedBytes: 1000, headers: {} });
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._progress!({ bytesDownloaded: 420, bytesTotal: 1000 });
      expect(handlers.onBegin).toHaveBeenCalledTimes(1);
      expect(handlers.onProgress).toHaveBeenCalledTimes(1);

      // Remove the url, which fires onWillRemove and stops the task.
      await queue.removeUrl("http://foo.com/a.mp3");
      expect(handlers.onWillRemove).toHaveBeenCalledTimes(1);

      // Trailing begin/progress callbacks can still fire on the now-removed task
      // (e.g. events already queued on the JS bridge). They must not re-notify
      // the client, which would leave their UI stuck at a stale fraction.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._begin!({ expectedBytes: 1000, headers: {} });
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      task._progress!({ bytesDownloaded: 420, bytesTotal: 1000 });

      expect(handlers.onBegin).toHaveBeenCalledTimes(1);
      expect(handlers.onProgress).toHaveBeenCalledTimes(1);
    });
  });

  describe("Finishing iOS background events", () => {
    const DONE_EVENT = {
      location: "whatever",
      bytesDownloaded: 8675309,
      bytesTotal: 8675309,
    };
    const SERVER_ERROR_EVENT = {
      error: "Internal Server Error",
      errorCode: 500,
    };

    afterEach(() => {
      Platform.OS = "ios";
    });

    it("finishes the event when a download errors", async () => {
      const handlers: DownloadQueueHandlers = { onError: jest.fn() };
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");
      await handlerOf<ErrorHandler>(created[0].error)(SERVER_ERROR_EVENT);

      expect(handlers.onError).toHaveBeenCalledTimes(1);
      expect(completeHandler).toHaveBeenCalledTimes(1);
      expect(completeHandler).toHaveBeenCalledWith(created[0].id);
    });

    it("finishes the event when a download finishes", async () => {
      const handlers: DownloadQueueHandlers = { onDone: jest.fn() };
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");
      await handlerOf<DoneHandler>(created[0].done)(DONE_EVENT);

      expect(handlers.onDone).toHaveBeenCalledTimes(1);
      expect(completeHandler).toHaveBeenCalledTimes(1);
      expect(completeHandler).toHaveBeenCalledWith(created[0].id);
    });

    it("finishes the event for an error from a removed download", async () => {
      const handlers: DownloadQueueHandlers = { onError: jest.fn() };
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.removeUrl("http://foo.com/a.mp3");
      await handlerOf<ErrorHandler>(created[0].error)({
        error: "cancelled",
        errorCode: -999,
      });

      expect(handlers.onError).not.toHaveBeenCalled();
      expect(completeHandler).toHaveBeenCalledTimes(1);
      expect(completeHandler).toHaveBeenCalledWith(created[0].id);
    });

    it("finishes the event even when the error handler throws", async () => {
      const handlerFailure = new Error("client bug");
      const handlers: DownloadQueueHandlers = {
        onError: jest.fn(() => {
          throw handlerFailure;
        }),
      };
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");

      await expect(
        handlerOf<ErrorHandler>(created[0].error)(SERVER_ERROR_EVENT)
      ).rejects.toBe(handlerFailure);
      expect(completeHandler).toHaveBeenCalledTimes(1);
    });

    it("finishes the event even when saving a finished download fails", async () => {
      const writeFailure = new Error("disk full");
      const handlers: DownloadQueueHandlers = { onDone: jest.fn() };
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");
      const write = jest
        .spyOn(KVFS.prototype, "write")
        .mockRejectedValueOnce(writeFailure);

      await expect(
        handlerOf<DoneHandler>(created[0].done)(DONE_EVENT)
      ).rejects.toBe(writeFailure);
      expect(handlers.onDone).not.toHaveBeenCalled();
      expect(completeHandler).toHaveBeenCalledTimes(1);
      write.mockRestore();
    });

    it("leaves background events alone on Android", async () => {
      Platform.OS = "android";
      const handlers: DownloadQueueHandlers = {
        onDone: jest.fn(),
        onError: jest.fn(),
      };
      const queue = new DownloadQueue();
      const created = mockTaskPerDownload();

      await queue.init({ domain: "mydomain", handlers });
      await queue.addUrl("http://foo.com/a.mp3");
      await queue.addUrl("http://foo.com/b.mp3");
      const [finishing, failing] = created;
      await handlerOf<DoneHandler>(finishing.done)(DONE_EVENT);
      await handlerOf<ErrorHandler>(failing.error)(SERVER_ERROR_EVENT);

      expect(handlers.onDone).toHaveBeenCalledTimes(1);
      expect(handlers.onError).toHaveBeenCalledTimes(1);
      expect(completeHandler).not.toHaveBeenCalled();
    });
  });
});
