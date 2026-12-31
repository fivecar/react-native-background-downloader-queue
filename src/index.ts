import {
  completeHandler,
  createDownloadTask,
  DownloadTask,
  ErrorHandlerParams,
  getExistingDownloadTasks,
} from "@fivecar/react-native-background-downloader";
import AsyncStorage from "@react-native-async-storage/async-storage";
import KeyValueFileSystem from "key-value-file-system";
import { Platform } from "react-native";
import RNFS from "react-native-fs";
import uuid from "react-uuid";

/**
 * Tasks the native downloader reports from a previous session. Unlike the
 * exported DownloadTask interface, these carry `destination` (on Android).
 */
type ExistingDownloadTask = Awaited<
  ReturnType<typeof getExistingDownloadTasks>
>[number];

interface Spec {
  id: string;
  url: string;
  path: string;
  /**
   * Creation time in timestamp millis. Zero if spec should be deleted on next
   * launch. If negative, the absolute value is the time it should be deleted.
   */
  createTime: number;
  // `finished` is true iff the download completed (via `done()`). Files can
  // exist at path even during the middle of a download, so you need a separate
  // flag to know you're done. Finally, don't always count on this to tell you
  // that the file still exists on disk; there are times, at least in the
  // simulator, when files on the virtual disk get flushed (e.g. on new build
  // installs).
  finished: boolean;
}

const ERROR_RETRY_DELAY_MS = 60 * 1000;

/**
 * The native downloader reports a failed HTTP response's status as the task's
 * errorCode (iOS: an NSURLErrorDomain error whose code is the status; Android:
 * DownloadManager's COLUMN_REASON, or the resumable downloader's status).
 * errorCode carries no domain, so reading it as a status is best effort: most
 * other failures fall outside this range (negative NSURLError codes on iOS,
 * DownloadManager's 1000+ ERROR_* reasons on Android), but iOS reports a
 * failure to move the finished file by its Cocoa file error code (e.g. 260,
 * 512-518), which lands inside it. None of those is a status we act on.
 */
const MIN_HTTP_STATUS = 100;
const MAX_HTTP_STATUS = 599;

/** The server says the url was removed on purpose, so retrying can't help. */
const HTTP_GONE = 410;

/**
 * Usually as final as 410, but CDNs also answer it for a while (a file
 * published before it has propagated, a flaky edge), so it only counts as
 * permanent once it repeats.
 */
const HTTP_NOT_FOUND = 404;

/** Consecutive 404s, one per retry, after which a url counts as gone. */
const NOT_FOUND_FAILURES_BEFORE_PERMANENT = 2;

/** The NetInfoStateType for mobile data. */
const CELLULAR_NETWORK_TYPE = "cellular";

/**
 * Marks a native task that was started for unmetered networks only. The native
 * downloader keeps it with the task, so we can tell after a relaunch.
 */
const UNMETERED_ONLY_METADATA = { unmeteredOnly: true };

/**
 * What reviveTask() does with a task the OS still had from a previous launch.
 */
enum Revival {
  /** Track it as-is (it's running or resumable). */
  Keep,
  /** Stop it and leave its spec pending, for init() to start again. */
  Restart,
  /** Stop it and don't download again (finished, or handed to error retry). */
  Discard,
}

/**
 * Derived directly from NetInfoState, but we don't want to force you to use
 * that package if you don't want. So we take just the subset of fields we
 * actually use.
 */
export interface DownloadQueueNetInfoState {
  /**
   * NetInfo's isConnected.
   *
   * @deprecated DownloadQueue no longer reads this. Being offline doesn't stop
   * downloads (the native downloader waits for connectivity by itself); only
   * `type` matters, for `activeNetworkTypes`. Kept so existing NetInfo-shaped
   * states still type-check.
   */
  isConnected?: boolean | null;
  /**
   * This should ideally be "unknown" | "none" | "wifi" | "cellular" |
   * "bluetooth" | "ethernet" | "wimax" | "vpn" | "other" | "mixed", to match
   * NetInfoStateType. However, by locking into that right now, this library
   * will break (Typescript-wise) if NetInfo adds new types of connections. So
   * we compromise and just accept "string". You should only use valid values,
   * though, if you want reasonable behavior from this library.
   */
  type: string;
}

export type DownloadQueueNetInfoUnsubscribe = () => void;
/**
 * A strict subset (in types) of NetInfo's addEventListener. Unless you
 * implement your own network detection, you should probably just pass
 * NetInfo.addEventListener.
 */
export type DownloadQueueAddEventListener = (
  listener: (state: DownloadQueueNetInfoState) => void
) => DownloadQueueNetInfoUnsubscribe;

export interface DownloadQueueStatus {
  url: string;
  path: string; // Path to the file on disk
  complete: boolean;
}

/**
 * Details about a failed download, passed to `onError`.
 */
export interface DownloadQueueErrorInfo {
  /**
   * The HTTP status of the failed response, if the failure was one. Best
   * effort: on iOS, a few file-system errors also report codes in 100-599.
   */
  httpStatus?: number;
  /**
   * True if retrying can't help, because the server says the url is gone:
   * HTTP 410, or 404 on consecutive tries. DownloadQueue doesn't retry these.
   * It tries again only when the url is removed and added back, or on the next
   * init().
   */
  permanent: boolean;
}

/** The HTTP status in a native downloader errorCode, if it holds one. */
function httpStatusFromErrorCode(errorCode: number): number | undefined {
  return errorCode >= MIN_HTTP_STATUS && errorCode <= MAX_HTTP_STATUS
    ? errorCode
    : undefined;
}

export interface DownloadQueueHandlers {
  onBegin?: (url: string, totalBytes: number) => void;
  /**
   * `fractionWritten` is 0 when the total size is unknown (e.g. the server
   * didn't send a Content-Length, in which case `totalBytes` is -1 or 0).
   */
  onProgress?: (
    url: string,
    fractionWritten: number,
    bytesWritten: number,
    totalBytes: number
  ) => void;
  onDone?: (url: string, localPath: string) => void;
  /**
   * This is async because `removeUrl` (and also `setQueue`, when it needs to
   * remove some urls) will block until you return from this, giving you the
   * opportunity in your app to remove any dependencies on the local file before
   * it's deleted.
   */
  onWillRemove?: (url: string) => Promise<void>;
  /**
   * Called when a download fails. Unless `info.permanent`, DownloadQueue
   * retries it every minute while the queue is active.
   */
  onError?: (url: string, error: any, info: DownloadQueueErrorInfo) => void;
  /**
   * Called each time the `activeNetworkTypes` gate closes (`paused` true) or
   * opens (`paused` false), with the connection type that caused it. Each
   * init() starts with the gate open, so within one init() calls alternate,
   * starting with a close. terminate() doesn't report the gate reopening, so
   * after a re-init() the first call may be another close. While the queue is
   * active, a close stops its downloads and an open restarts them. It's called even while you've paused the queue
   * yourself (the gate then doesn't touch downloads), and may be called during
   * init(), before init() resolves (the queue's methods throw until then). It
   * must not throw.
   */
  onAutoPauseChange?: (paused: boolean, networkType: string) => void;
}

/**
 * Optional settings to pass to DownloadQueue.init()
 */
export interface DownloadQueueOptions {
  /**
   * By default, AsyncStorage keys and RNFS filenames are prefixed with
   * "DownloadQueue/main". If you want to use something other than "main", pass
   * it here. This is commonly used to manage different queues for different
   * users (e.g. you can use userId as the domain).
   */
  domain?: string;
  /**
   * Callbacks for events related to ongoing downloads
   */
  handlers?: DownloadQueueHandlers;
  /**
   * Pass this (with `netInfoFetchState`) to use `activeNetworkTypes`. Usually
   * easiest to literally pass `NetInfo.addEventListener`. Going offline doesn't
   * stop downloads by itself: the native downloader waits for connectivity and
   * carries on.
   */
  netInfoAddEventListener?: DownloadQueueAddEventListener;
  /**
   * Callback that gets the current network state. If you pass
   * `netInfoAddEventListener`, you must pass this as well. The easiest thing
   * is usually to pass `NetInfo.fetch`.
   */
  netInfoFetchState?: () => Promise<DownloadQueueNetInfoState>;
  /**
   * The NetInfoStateType values for which downloads will be allowed. Only works
   * if you also pass `netInfoAddEventListener`. If `activeNetworkTypes` is
   * undefined or [], downloads will happen on all connection types. A common
   * practice is to pass ["wifi", "ethernet"] if you want to help users avoid
   * cell data charges. As of @react-native-community/netinfo@9.3.7, valid
   * values are "unknown" | "none" | "wifi" | "cellular" | "bluetooth" |
   * "ethernet" | "wimax" | "vpn" | "other" | "mixed".
   *
   * Android runs downloads even while your app doesn't, so if the list leaves
   * out "cellular", they're also restricted to unmetered networks there. On a
   * network that Android considers metered, even of a type you listed (e.g. a
   * phone's hotspot, or Bluetooth tethering), they wait for another one, with
   * no event to tell you. Downloads from an earlier
   * session that ran under the other rule are stopped and start over, so pass
   * your user's current setting here rather than changing it after init().
   */
  activeNetworkTypes?: string[];
  /**
   * Whether to start the queue in an active state where downloads will be
   * started. If false, the queue won't start any downloads until you call
   * resumeAll(). Downloads the OS was already running in the background when
   * your app launched keep running (unless `activeNetworkTypes` forbids the
   * current connection, or on Android has changed about "cellular").
   */
  startActive?: boolean;
  /**
   * Callback used to get a pathname from a URL. By default, files are saved
   * without any particular extension. But if you need the server extension to
   * be preserved (e.g. you pass the file to a media player that uses the
   * extension to determine its data format), pass a function here that returns
   * a path given a URL (e.g. for `https://foo.com/baz/moo.mp3?q=song`, returns
   * `baz/moo.mp3`). The easiest way to implement this, if you already have
   * a React Native polyfill for URL, is:
   *
   * function urlToPath(url) {
   *  const parsed = new URL(url);
   *  return parsed.pathname;
   * }
   *
   * If you don't have a polyfill, you can use something like
   * https://www.npmjs.com/package/react-native-url-polyfill
   */
  urlToPath?: (url: string) => string;
}

/**
 * A queue for downloading files in the background. You should call init()
 * before using any other methods. A suggested practice is to have one queue
 * per userId, using that userId as the queue's `domain`, if you want downloads
 * several users to occur concurrently and not interfere with each other.
 */
export default class DownloadQueue {
  private domain = "main";
  private specs: Spec[] = [];
  private tasks: DownloadTask[] = [];
  private inited = false;
  private kvfs: KeyValueFileSystem = new KeyValueFileSystem(
    AsyncStorage,
    "DownloadQueue"
  );
  private handlers?: DownloadQueueHandlers = undefined;
  private active = true;
  private urlToPath?: (url: string) => string = undefined;
  /** Specs waiting for the retry timer to restart them. */
  private erroredIds = new Set<string>();
  /**
   * Specs whose url is gone (see DownloadQueueErrorInfo.permanent). Nothing
   * restarts them until they're removed (see removeTask()) or the queue is
   * re-inited.
   */
  private permanentlyFailedIds = new Set<string>();
  /**
   * How many times in a row each spec's url has just answered 404. Cleared on removeUrl(), done
   * and terminate(), and by any other result; not in removeTask(), which every failure also calls.
   */
  private notFoundFailures = new Map<string, number>();
  private errorTimer: NodeJS.Timeout | null = null;
  private netInfoUnsubscriber?: () => void;
  private netInfoFetchState?: () => Promise<DownloadQueueNetInfoState>;
  private activeNetworkTypes: string[] = [];
  // True between storing new activeNetworkTypes and applying them against a
  // network state, so retrying with the same types after a fetch failure isn't
  // skipped.
  private activeNetworkTypesUnapplied = false;
  private wouldAutoPause = false; // Whether we'd pause if the user didn't
  private isPausedByUser = false; // Whether the client called pauseAll()

  /**
   * Gets everything started (e.g. reconstitutes state from storage and
   * reconciles it with downloads that might have completed in the background,
   * subscribes to events, etc). You must call this first.
   *
   * @param options (optional) Configuration for the queue
   * @param options.handlers (optional) Callbacks for events
   * @param options.domain (optional) By default, AsyncStorage keys and RNFS
   * filenames are prefixed with "DownloadQueue/main". If you want to use
   * something other than "main", pass it here. This is commonly used to
   * manage different queues for different users (e.g. you can use userId
   * as the domain).
   * @param options.startActive (optional) Whether to start the queue in an
   * active state where downloads will be started. If false, the queue won't
   * start any downloads until you call resumeAll(). Downloads the OS was
   * already running in the background when your app launched keep running
   * (unless `activeNetworkTypes` forbids the current connection, or on Android
   * has changed about "cellular").
   * @param options.netInfoAddEventListener (optional) Pass this (with
   * `netInfoFetchState`) to use `activeNetworkTypes`. Usually easiest to
   * literally pass `NetInfo.addEventListener`. Going offline doesn't stop
   * downloads by itself.
   * @param options.netInfoFetchState (optional )Callback that gets the current
   * network state. If you pass `netInfoAddEventListener`, you must pass this as
   * well. The easiest thing is usually to pass `NetInfo.fetch`.
   * @param options.activeNetworkTypes (optional) The NetInfoStateType values
   * for which downloads will be allowed. Only works if you also pass
   * `netInfoAddEventListener`. If `activeNetworkTypes` is undefined or [],
   * downloads will happen on all connection types. A common practice is to pass
   * ["wifi", "ethernet"] if you want to help users avoid cell data charges. As
   * of @react-native-community/netinfo@9.3.7, valid values are "unknown" |
   * "none" | "wifi" | "cellular" | "bluetooth" | "ethernet" | "wimax" | "vpn" |
   * "other" | "mixed".
   */
  async init({
    domain = "main",
    handlers = undefined,
    netInfoAddEventListener = undefined,
    netInfoFetchState = undefined,
    activeNetworkTypes = [],
    startActive = true,
    urlToPath = undefined,
  }: DownloadQueueOptions = {}): Promise<void> {
    if (this.inited) {
      throw new Error("DownloadQueue already initialized");
    }

    this.domain = domain;
    this.handlers = handlers;
    this.urlToPath = urlToPath;

    // This is safe to call even if it already exists. It'll also create all
    // necessary parent directories.
    await RNFS.mkdir(this.getDomainedBasePath(), {
      NSURLIsExcludedFromBackupKey: true,
    });

    const [specData, existingTasks] = await Promise.all([
      this.kvfs.readMulti<Spec>(`${this.keyFromId("")}*`),
      getExistingDownloadTasks(),
    ]);
    const now = Date.now();
    const seenUrls = new Set<string>();
    const dupeSpecIds = new Set<string>();
    const loadedSpecs = specData.map(data => {
      const spec = data.value as Spec;

      // This deduplicates specs that might have been written multiple times,
      // which has happened in the past based on client use mistakes.
      if (seenUrls.has(spec.url)) {
        dupeSpecIds.add(spec.id);
      } else {
        seenUrls.add(spec.url);
      }
      return spec;
    });
    const deletes = loadedSpecs.filter(
      spec =>
        spec.createTime === 0 ||
        (spec.createTime < 0 && -spec.createTime <= now) ||
        dupeSpecIds.has(spec.id)
    );
    const deleteIds = new Set(deletes.map(spec => spec.id));

    // Process deletions before all other things. Simplifies logic around all
    // the logic below (e.g. tasks to revive/etc) if deletions have happened
    // already.
    await Promise.all(
      deletes.map(spec => this.kvfs.rm(this.keyFromId(spec.id)))
    );

    this.specs = loadedSpecs.filter(spec => !deleteIds.has(spec.id));

    // Fix up paths before anything checks whether files exist. Otherwise a
    // moved home directory makes every finished download look missing, and we
    // download them all over again.
    await Promise.all(this.specs.map(spec => this.rebaseSpecPath(spec)));

    this.active = startActive;
    this.isPausedByUser = !startActive;

    // Evaluate the network gate before reviving tasks or starting downloads. If
    // the current connection isn't allowed (e.g. wifi-only while on cellular),
    // onNetInfoChanged() calls pauseAllInternal(), which flips this.active off.
    // That way revivals stop running tasks instead of keeping them, and specs
    // stay pending instead of starting -- so nothing downloads on a forbidden
    // network.
    this.wouldAutoPause = false;
    this.activeNetworkTypesUnapplied = false;

    if (
      activeNetworkTypes.length > 0 &&
      (!netInfoAddEventListener || !netInfoFetchState)
    ) {
      throw new Error(
        "If you pass `activeNetworkTypes`, you must also pass both `netInfoAddEventListener` and `netInfoFetchState`"
      );
    }
    if (netInfoAddEventListener && !netInfoFetchState) {
      throw new Error(
        "If you pass `netInfoAddEventListener`, you must also pass `netInfoFetchState`"
      );
    }
    this.activeNetworkTypes = activeNetworkTypes;
    this.netInfoFetchState = netInfoFetchState;
    if (netInfoAddEventListener) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const state = await this.netInfoFetchState!();

      await this.onNetInfoChanged(state);
    }

    // First revive tasks that were working in the background
    if (existingTasks.length > 0) {
      await Promise.all(existingTasks.map(task => this.reviveTask(task)));
    }

    // Settle the finished state of specs without tasks, so that the unfinished
    // ones are pending.
    await Promise.all(
      this.specs.map(async spec => {
        if (
          existingTasks.some(task => task.id === spec.id) ||
          spec.createTime <= 0
        ) {
          return;
        }
        await this.reconcileFinishStateWithFile(spec);
        if (spec.finished) {
          // Notify handlers about already-finished specs without tasks
          try {
            const fileSpec = await RNFS.stat(spec.path);

            this.handlers?.onBegin?.(spec.url, fileSpec.size);
            this.handlers?.onDone?.(spec.url, spec.path);
          } catch {
            // File doesn't exist, treat as not finished
            spec.finished = false;
            await this.kvfs.write(this.keyFromId(spec.id), spec);
          }
        }
      })
    );

    // Start everything pending in one place, now that revivals and finish
    // states have settled. This includes revived tasks we had to restart.
    if (this.active) {
      this.startPendingSpecs();
    }

    // Delete every file that no spec owns now, matching on the exact filename.
    // Matching on id alone would keep stale files, like a partial download
    // left under an extension that urlToPath no longer gives. Paths that move
    // later in this session are swept on the next init(). This relies on
    // setSpecPath() assigning spec.path before it awaits, since start() doesn't
    // await it.
    const ownedFilenames = new Set(
      this.specs.map(spec => filenameFromPath(spec.path))
    );
    const dirFilenames = await this.getDirFilenames();
    await Promise.all(
      dirFilenames
        .filter(filename => !ownedFilenames.has(filename))
        .map(filename => this.unlinkQuietly(this.pathFromFilename(filename)))
    );

    this.scheduleDeletions(
      this.specs.filter(spec => -spec.createTime > now),
      now
    );

    // Only listen for network changes once init()'s own starts are done.
    // Otherwise the gate opening mid-init() would start pending specs that
    // init() then starts again, giving one id two native tasks.
    if (netInfoAddEventListener) {
      this.netInfoUnsubscriber = netInfoAddEventListener(
        (state: DownloadQueueNetInfoState) => {
          // The caller's listener signature is synchronous (it comes from
          // NetInfo.addEventListener), so we can't await this here.
          void this.onNetInfoChanged(state);
        }
      );
    }

    this.inited = true;
  }

  /**
   * Terminates all pending downloads and stops all activity, including
   * processing lazy-deletes. You can re-init() if you'd like -- but in most
   * cases where you plan to re-init, pauseAll() might be what you really meant.
   */
  async terminate(): Promise<void> {
    this.active = false;
    await Promise.all(this.tasks.map(task => task.stop()));
    this.tasks = [];
    this.specs = [];
    this.handlers = undefined;
    this.urlToPath = undefined;
    this.inited = false;
    this.erroredIds.clear();
    this.permanentlyFailedIds.clear();
    this.notFoundFailures.clear();
    this.activeNetworkTypesUnapplied = false;
    this.stopErrorTimer();
    if (this.netInfoUnsubscriber) {
      this.netInfoUnsubscriber();
      this.netInfoUnsubscriber = undefined;
    }
  }

  /**
   * Downloads a url to the local documents directory. Safe to call if it's
   * already been added before. If it's been lazy-deleted, it'll be revived.
   *
   * @param url Remote url to download
   */
  async addUrl(url: string): Promise<void> {
    this.verifyInitialized();

    const curSpec = this.specs.find(spec => spec.url === url);
    if (curSpec) {
      // Revive lazy-deletion cases
      if (curSpec.createTime <= 0) {
        curSpec.createTime = Date.now();

        const [fileExists] = await Promise.all([
          RNFS.exists(curSpec.path),
          this.kvfs.write(this.keyFromId(curSpec.id), curSpec),
        ]);
        if (!curSpec.finished || !fileExists) {
          this.startIfActive(curSpec);
        } else {
          // If we already have the file, and you're reviving it from deletion,
          // send "begin" and "done" notifications so that most clients can
          // treat it the same as a fresh download.
          const fileSpec = await RNFS.stat(curSpec.path);

          this.handlers?.onBegin?.(curSpec.url, fileSpec.size);
          this.handlers?.onDone?.(curSpec.url, curSpec.path);
        }
      }
      return;
    }

    const id = uuid();
    const spec: Spec = {
      id,
      url,
      path: this.pathFromId(id, this.extensionFromUri(url)),
      createTime: Date.now(),
      finished: false,
    };

    // Do this first, before starting the download, so that we don't leave any
    // orphans (e.g. if we start a download first but then error on writing the
    // spec).
    await this.kvfs.write(this.keyFromId(id), spec);
    this.specs.push(spec);
    this.startIfActive(spec);
  }

  /**
   * Removes a url record and any associated file that's been downloaded. Can
   * optionally be a lazy delete.
   *
   * @param url Url to remove, including the downloaded file associated with it
   * @param deleteTime (optional) The timestamp beyond which the file associated
   * with the url should be deleted, or zero if it should be deleted the next
   * time DownloadQueue is initialized. The record of the url, in the meantime,
   * won't be acknowledged via DownloadQueue's API.
   */
  async removeUrl(url: string, deleteTime = -1): Promise<void> {
    this.verifyInitialized();

    return await this.removeUrlInternal(url, deleteTime);
  }

  private async removeUrlInternal(
    url: string,
    deleteTime: number,
    scheduleDeletion = true
  ): Promise<void> {
    const index = this.specs.findIndex(spec => spec.url === url);

    if (index < 0) {
      return;
    }

    const spec = this.specs[index];

    // Block here to give caller the chance to remove any UI elements that might
    // have depended on the local file being available.
    await this.handlers?.onWillRemove?.(spec.url);

    const task = this.removeTask(spec.id);
    if (task) {
      await task.stop();
    }
    this.notFoundFailures.delete(spec.id);

    // If it's a lazy delete, just update the spec but don't mess with files.
    if (deleteTime >= 0) {
      spec.createTime = -deleteTime; // Negative zero also ok for us.
      await this.kvfs.write(this.keyFromId(spec.id), spec);
      if (scheduleDeletion && deleteTime > 0) {
        this.scheduleDeletions([spec], Date.now());
      }
    } else {
      await this.kvfs.rm(this.keyFromId(spec.id));
      this.specs.splice(index, 1);
      await this.unlinkQuietly(spec.path);
    }
  }

  /**
   * Sets the sum total of urls to keep in the queue. If previously-added urls
   * don't show up here, they'll be removed. New urls will be added.
   *
   * @param deleteTime (optional) The timestamp beyond which files associated
   * with removed urls should be deleted, or zero if they should be deleted the
   * next time DownloadQueue is initialized. The record of those urls, in the
   * meantime, won't be acknowledged via DownloadQueue's API.
   */
  async setQueue(urls: string[], deleteTime = -1): Promise<void> {
    this.verifyInitialized();

    const urlSet = new Set(urls);
    const liveUrls = new Set(
      this.specs.filter(spec => spec.createTime > 0).map(spec => spec.url)
    );
    // Using urlSet instead of urls in the filter automatically deduplicates
    // any URLs the caller might have duplicated.
    const urlsToAdd = [...urlSet].filter(url => !liveUrls.has(url));
    const specsToRemove = this.specs.filter(
      spec => !urlSet.has(spec.url) && spec.createTime > 0
    );
    const urlsToRemove = specsToRemove.map(spec => spec.url);

    // We could create logic that's more efficient than this (e.g. by bundling
    // bulk operations on this.kvfs/etc), but it requires that we keep the lazy-
    // delete logic consistent with add/removeUrl. The risk of bugs is not worth
    // the performance boost if you assume most people aren't massively churning
    // their queues.
    for (const url of urlsToRemove) {
      await this.removeUrlInternal(url, deleteTime, false);
    }
    this.scheduleDeletions(specsToRemove, Date.now());
    for (const url of urlsToAdd) {
      await this.addUrl(url);
    }
  }

  /**
   * Returns the status of all urls in the queue, excluding urls marked for
   * deletion.
   *
   * @returns urls, paths to local files, and whether the file has been
   *    completely downloaded. If `!complete`, the file may be only partially
   *    downloaded.
   */
  async getQueueStatus(): Promise<DownloadQueueStatus[]> {
    this.verifyInitialized();

    const liveSpecs = this.specs.filter(spec => spec.createTime > 0);

    return await Promise.all(
      liveSpecs.map(async (spec: Spec): Promise<DownloadQueueStatus> => {
        // Not all files on disk are necessarily complete (they could be
        // partially downloaded). So filter by `finished`. But you also can't
        // trust that completely because sometimes the disk files are flushed
        // (e.g. on iOS simulator when installing a new build). So we
        // double-check that the file actually exists.
        const complete = spec.finished && (await RNFS.exists(spec.path));
        return {
          url: spec.url,
          path: spec.path,
          complete,
        };
      })
    );
  }

  /**
   * Returns the status of a single url in the queue, excluding urls marked for
   * deletion.
   */
  async getStatus(url: string): Promise<DownloadQueueStatus | null> {
    this.verifyInitialized();

    const spec = this.specs.find(
      spec => spec.url === url && spec.createTime > 0
    );
    if (!spec) {
      return null;
    }

    return {
      url: spec.url,
      path: spec.path,
      complete: spec.finished && (await RNFS.exists(spec.path)),
    };
  }

  /**
   * Pauses all active downloads. Most used to implement wifi-only downloads,
   * by pausing when NetInfo reports a non-wifi connection.
   *
   * In-flight downloads are stopped, and restart from the beginning on
   * resumeAll(). See pauseAllInternal() for why they aren't paused natively.
   */
  async pauseAll(): Promise<void> {
    this.verifyInitialized();

    this.isPausedByUser = true;
    await this.pauseAllInternal();
  }

  /**
   * Stops every task and leaves its spec pending, for resumeAllInternal() to
   * start again. We deliberately don't use the downloader's pause(): on iOS it
   * is cancelByProducingResumeData, which only yields resume data if the
   * server sends an ETag or Last-Modified validator (many podcast CDNs, e.g.
   * Megaphone, don't). Without resume data the task is silently cancelled and
   * a later resume() is a no-op, so the download would never finish. Stopping
   * and restarting costs the partial bytes, but always completes.
   */
  private async pauseAllInternal(): Promise<void> {
    // Settle all state before awaiting, so a resumeAll() during the await
    // isn't undone afterwards.
    this.active = false;
    this.stopErrorTimer();

    const stoppingTasks = this.tasks;

    this.tasks = [];
    await Promise.all(stoppingTasks.map(task => task.stop()));
  }

  /**
   * Resumes all downloads that were previously paused, and starts any urls
   * added while paused. Calling it again while already active does nothing.
   * If you init() with startActive === false, you'll want to call this at
   * some point or else downloads will never happen. Also, downloads will only
   * proceed if the network connection type passes the `activeNetworkTypes`
   * filter (which by default allows all connection types).
   */
  async resumeAll(): Promise<void> {
    this.verifyInitialized();

    this.isPausedByUser = false;
    if (!this.wouldAutoPause) {
      // We only resume downloads if we weren't told otherwise to auto-pause
      // based on network conditions.
      await this.resumeAllInternal();
    }
  }

  private async resumeAllInternal(): Promise<void> {
    this.active = true;

    // The only PAUSED tasks we hold were revived from a previous launch while
    // inactive: e.g. paused by an older version of this library, or recreated
    // by the native module from stored resume data. We resume rather than
    // restart them, to keep their resume data where the server supports it.
    // If the resume fails (e.g. a recreated task's signed redirect url has
    // expired), the native module reports an error and the retry timer
    // restarts the spec from its url. Tasks already DOWNLOADING (e.g. revived
    // ones we let keep running) are left alone, so calling this twice is
    // harmless.
    const suspendedTasks = this.tasks.filter(task => task.state === "PAUSED");

    this.startPendingSpecs();
    await Promise.all(suspendedTasks.map(task => task.resume()));

    if (this.erroredIds.size > 0) {
      this.ensureErrorTimerOn();
    }
  }

  /**
   * Gets a remote or local url, preferring to the local path when possible. If
   * the local file hasn't yet been downloaded, returns the remote url. Also
   * returns the remote url if the record is being lazy-deleted.
   * @param url The remote URL to check for local availability
   * @returns A local file path if the URL has already been downloaded, else url
   */
  async getAvailableUrl(url: string): Promise<string> {
    this.verifyInitialized();

    const spec = this.specs.find(spec => spec.url === url);

    if (!spec || !spec.finished || spec.createTime <= 0) {
      return url;
    }

    const fileExists = await RNFS.exists(spec.path);
    return fileExists ? spec.path : url;
  }

  private removeTask(id: string): DownloadTask | undefined {
    const taskIndex = this.tasks.findIndex(task => task.id === id);
    let task: DownloadTask | undefined;

    if (taskIndex >= 0) {
      task = this.tasks[taskIndex];
      this.tasks.splice(taskIndex, 1);
    }

    this.erroredIds.delete(id);
    this.permanentlyFailedIds.delete(id);
    if (this.erroredIds.size === 0) {
      this.stopErrorTimer();
    }
    return task;
  }

  private start(spec: Spec) {
    // Downloads always go to the path we'd assign today, which picks up any
    // change in urlToPath's extension. Nothing is downloading this spec when
    // start() is called, so a file at the old path is a stale partial: delete
    // it rather than leave it for the next init() to sweep. We don't await
    // either step, to keep start() synchronous for its callers; setSpecPath()
    // never throws, and spec.path is updated before it returns its promise.
    const path = this.pathFromId(spec.id, this.extensionFromUri(spec.url));

    if (spec.path !== path) {
      void this.unlinkQuietly(spec.path);
    }
    void this.setSpecPath(spec, path);

    const task = createDownloadTask({
      id: spec.id,
      url: spec.url,
      destination: spec.path,
      ...(this.requiresUnmetered() && {
        isAllowedOverMetered: false,
        metadata: UNMETERED_ONLY_METADATA,
      }),
    });

    this.addTask(spec.url, task);
    task.start();
  }

  /**
   * Whether downloads have to stay off metered networks. Our own gate (see
   * onNetInfoChanged()) needs JavaScript, but Android carries on with downloads
   * after the app is gone, on whatever network comes next. So there the native
   * downloader has to know the rule as well.
   */
  private requiresUnmetered(): boolean {
    return (
      Platform.OS === "android" &&
      this.activeNetworkTypes.length > 0 &&
      !this.activeNetworkTypes.includes(CELLULAR_NETWORK_TYPE)
    );
  }

  /**
   * Whether a native task was started under the network rule that applies now.
   * The rule of a native task can't be changed, so one that doesn't follow it
   * has to be restarted.
   */
  private followsNetworkRule(task: DownloadTask): boolean {
    return Boolean(task.metadata?.unmeteredOnly) === this.requiresUnmetered();
  }

  private async restartTasksWithOldNetworkRule() {
    const oldTasks = this.tasks.filter(task => !this.followsNetworkRule(task));

    if (oldTasks.length === 0) {
      return;
    }
    // Not a filter on this.tasks: a task can be the retry of a failed download,
    // and startPendingSpecs() leaves those to the retry timer.
    oldTasks.forEach(task => this.removeTask(task.id));
    await Promise.all(oldTasks.map(task => task.stop()));
    if (this.active) {
      this.startPendingSpecs();
    }
  }

  /**
   * Starts the download if the queue is active. Otherwise the spec is left
   * pending (see isPending()), and resumeAllInternal() starts it. We never
   * start a download only to pause it: see pauseAllInternal() for why a
   * paused download may never resume.
   */
  private startIfActive(spec: Spec) {
    if (this.active) {
      this.start(spec);
    }
  }

  /**
   * A pending spec is one that still needs downloading but has no task: either
   * it hasn't started because the queue is inactive, or its task was stopped by
   * pauseAllInternal(). Errored specs are excluded, since the retry timer owns
   * restarting them, as are permanently failed ones, which nothing restarts.
   */
  private isPending(spec: Spec): boolean {
    return (
      !spec.finished &&
      spec.createTime > 0 &&
      !this.erroredIds.has(spec.id) &&
      !this.permanentlyFailedIds.has(spec.id) &&
      !this.tasks.some(task => task.id === spec.id)
    );
  }

  private startPendingSpecs() {
    this.specs
      .filter(spec => this.isPending(spec))
      .forEach(spec => this.start(spec));
  }

  /**
   * Whether this exact task object is one we're tracking. Callbacks from tasks
   * we've since stopped or removed can still arrive on the JS bridge, and must
   * be ignored. We compare objects rather than ids because a stopped spec is
   * restarted under the same id, and its old task's callbacks mustn't act on
   * the new task.
   */
  private isCurrentTask(task: DownloadTask): boolean {
    return this.tasks.includes(task);
  }

  /**
   * Sets the types of networks which you want downloads to occur on.
   * @param types The network types to allow downloads on. These should come
   * from `NetInfo.NetInfoStateType`, e.g. `["wifi", "cellular"]`. If you pass
   * an empty array, downloads will happen under all network connection types.
   * On Android, adding or removing "cellular" restarts running downloads from
   * the beginning (see `activeNetworkTypes` in DownloadQueueOptions).
   */
  async setActiveNetworkTypes(types: string[]): Promise<void> {
    this.verifyInitialized();

    if (
      !this.activeNetworkTypesUnapplied &&
      this.activeNetworkTypes.length === types.length &&
      this.activeNetworkTypes.every(type => types.includes(type))
    ) {
      return;
    }

    if (!this.netInfoFetchState) {
      throw new Error(
        "Can't `setActiveNetworkType` without having init'd with `netInfoFetchState`"
      );
    }
    this.activeNetworkTypes = types;
    this.activeNetworkTypesUnapplied = true;
    // First, since it has to happen even if fetching the network state fails
    await this.restartTasksWithOldNetworkRule();

    const state = await this.netInfoFetchState();
    await this.onNetInfoChanged(state);
  }

  private addTask(url: string, task: DownloadTask) {
    task
      .begin(data => {
        // The task may have been removed (e.g. via removeUrl) or stopped (e.g.
        // by pauseAll, then restarted under the same id) before a trailing
        // begin callback already queued on the JS bridge fires. Like doDone,
        // we no-op so we don't notify clients about a download that's gone.
        if (!this.isCurrentTask(task)) {
          return;
        }
        this.handlers?.onBegin?.(url, data.expectedBytes);
      })
      .progress(({ bytesDownloaded, bytesTotal }) => {
        // See note in begin() above: a trailing progress callback can fire
        // after the task has been removed, so we no-op to avoid re-notifying
        // clients.
        if (!this.isCurrentTask(task)) {
          return;
        }
        // bytesTotal can be -1 (unknown Content-Length) or 0, in which case we
        // can't compute a meaningful fraction. Report 0 rather than a negative
        // or NaN value, while still passing the raw byte counts through.
        const fraction = bytesTotal > 0 ? bytesDownloaded / bytesTotal : 0;
        this.handlers?.onProgress?.(url, fraction, bytesDownloaded, bytesTotal);
      })
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      .done(() =>
        this.handleBackgroundEvent(task, () => this.doDone(url, task))
      )
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      .error(error =>
        this.handleBackgroundEvent(task, () => this.doError(url, task, error))
      );
    this.tasks.push(task);
  }

  /**
   * Done and error are the events that end a task, and either can be what
   * woke the app for a background session on iOS. However handling goes,
   * stale events and failures included, iOS must then be told the event was
   * handled, so it can suspend the app again.
   */
  private async handleBackgroundEvent(
    task: DownloadTask,
    handle: () => void | Promise<void>
  ) {
    try {
      await handle();
    } finally {
      this.finishBackgroundEvent(task);
    }
  }

  private doError(url: string, task: DownloadTask, error: ErrorHandlerParams) {
    // See note in begin() above. A stale error mustn't mark a removed url as
    // errored, or a stopped one that's pending a restart.
    if (!this.isCurrentTask(task)) {
      return;
    }
    this.removeTask(task.id);
    this.recordFailure(url, task.id, error, error.errorCode);
  }

  /**
   * Hands a failed download to the retry timer, unless its url is gone, then
   * tells the client. State is settled first, so the client sees it.
   */
  private recordFailure(
    url: string,
    id: string,
    error: unknown,
    errorCode: number
  ) {
    const httpStatus = httpStatusFromErrorCode(errorCode);
    const notFoundFailures =
      httpStatus === HTTP_NOT_FOUND
        ? (this.notFoundFailures.get(id) ?? 0) + 1
        : 0;
    const permanent =
      httpStatus === HTTP_GONE ||
      notFoundFailures >= NOT_FOUND_FAILURES_BEFORE_PERMANENT;

    if (notFoundFailures > 0) {
      this.notFoundFailures.set(id, notFoundFailures);
    } else {
      this.notFoundFailures.delete(id);
    }
    if (permanent) {
      this.permanentlyFailedIds.add(id);
    } else {
      this.erroredIds.add(id);
      this.ensureErrorTimerOn();
    }

    const info: DownloadQueueErrorInfo =
      httpStatus === undefined ? { permanent } : { httpStatus, permanent };
    this.handlers?.onError?.(url, error, info);
  }

  private async doDone(url: string, task: DownloadTask) {
    const spec = this.specs.find(spec => spec.url === url);

    // See note in addTask()'s begin(): a done from a task we've removed or
    // stopped is stale. If we acted on it, removeTask() would drop the task
    // that replaced it under the same id.
    if (!spec || !this.isCurrentTask(task)) {
      // A missing spec in theory shouldn't ever happen -- basically the
      // downloader telling us it's completed the download of a spec we've
      // never heard about. But we're being extra careful here not to crash the
      // client app if this ever happens.
      return;
    }

    this.removeTask(task.id);
    this.notFoundFailures.delete(spec.id);
    spec.finished = true;
    await this.kvfs.write(this.keyFromId(spec.id), spec);

    // Only notify the client once everything has completed successfully and
    // our internal state is consistent.
    this.handlers?.onDone?.(url, spec.path);
  }

  /**
   * Tells iOS we've handled a background session event, so it can suspend the
   * app again. Only handleBackgroundEvent() should call this.
   */
  private finishBackgroundEvent(task: DownloadTask) {
    if (Platform.OS === "ios") {
      void completeHandler(task.id);
    }
  }

  /**
   * Retries only run while the queue is active. resumeAllInternal() turns the
   * timer back on if errors accumulated while inactive.
   */
  private ensureErrorTimerOn() {
    if (this.active && !this.errorTimer) {
      this.errorTimer = setInterval(() => {
        this.retryErroredTasks();
      }, ERROR_RETRY_DELAY_MS);
    }
  }

  private stopErrorTimer() {
    if (this.errorTimer) {
      clearInterval(this.errorTimer);
      this.errorTimer = null;
    }
  }

  private retryErroredTasks() {
    this.erroredIds.forEach(id => {
      const task = this.tasks.find(task => task.id === id);
      const spec = this.specs.find(spec => spec.id === id);

      // If we've written our code correctly, spec should always be present
      // if we have an errorId. But we're being extra paranoid here.
      if (!task && spec && !spec.finished && spec.createTime > 0) {
        this.start(spec);
      }
    });
  }

  private scheduleDeletions(toDelete: Spec[], basisTimestamp: number) {
    const wakeUpTimes = new Set(
      toDelete.map(spec => roundToNextMinute(-spec.createTime))
    );

    // We chunk the wakeup times into whole minutes in case someone's managing a
    // huge cache of files that all need deletion.
    for (const wakeUpTime of wakeUpTimes) {
      const timeout = wakeUpTime - basisTimestamp;
      setTimeout(() => {
        void this.deleteExpiredSpecs(wakeUpTime);
      }, timeout);
    }
  }

  /**
   * Doesn't handle createTime === 0 cases, which are deleted during init()
   * @param basisTimestamp The timestamp to use as the basis for deletion
   */
  private async deleteExpiredSpecs(basisTimestamp: number) {
    const toDelete = this.specs.filter(
      spec => spec.createTime < 0 && -spec.createTime <= basisTimestamp
    );
    const delIds = new Set(toDelete.map(spec => spec.id));

    await Promise.all(
      toDelete.map(async spec => {
        await this.kvfs.rm(this.keyFromId(spec.id));
        await this.unlinkQuietly(spec.path);
      })
    );
    this.specs = this.specs.filter(spec => !delIds.has(spec.id));
  }

  private async onNetInfoChanged(
    state: DownloadQueueNetInfoState
  ): Promise<void> {
    this.activeNetworkTypesUnapplied = false;
    // Only the connection type gates downloads. Being offline isn't a reason
    // to stop: background URLSession (iOS) and DownloadManager (Android) wait
    // out lost connectivity themselves, whereas stopping discards the partial
    // download (see pauseAllInternal()). With activeNetworkTypes set, "none"
    // and "unknown" still close the gate since they aren't allowed types:
    // a task left running could otherwise reconnect over a forbidden network
    // (e.g. cellular) while the app is suspended and can't stop it.
    const shouldAutoPause =
      this.activeNetworkTypes.length > 0 &&
      !this.activeNetworkTypes.includes(state.type);

    if (shouldAutoPause === this.wouldAutoPause) {
      return;
    }
    this.wouldAutoPause = shouldAutoPause;

    // We only ever pause/resume when the user hasn't themselves explicitly
    // asked us to pause. If they have, we leave their wishes alone. Both
    // settle the queue's state synchronously, before their first await, so
    // we notify before awaiting: that keeps notifications in the order the
    // gate changed, even if another change arrives while tasks are stopping.
    let settling: Promise<void> | undefined;

    if (!this.isPausedByUser) {
      settling = shouldAutoPause
        ? this.pauseAllInternal()
        : this.resumeAllInternal();
    }
    this.handlers?.onAutoPauseChange?.(shouldAutoPause, state.type);
    await settling;
  }

  private async reviveTask(task: ExistingDownloadTask) {
    const spec = this.specs.find(spec => spec.id === task.id);

    if (spec) {
      // The native task's destination (only reported on Android) is where its
      // bytes actually go. It can differ from the stored path if start() moved
      // the spec to a new extension but the save was lost, so trust the task.
      if (task.destination) {
        await this.setSpecPath(
          spec,
          this.pathFromFilename(filenameFromPath(task.destination))
        );
      }
      await this.reconcileFinishStateWithFile(spec);
    }

    // Don't revive finished tasks or ones that already have lazy deletes in
    // progress.
    if (spec && !spec.finished && spec.createTime > 0) {
      let revival: Revival = Revival.Keep;

      switch (task.state) {
        case "DOWNLOADING":
          if (!this.followsNetworkRule(task)) {
            revival = Revival.Restart;
            break;
          }
          if (this.wouldAutoPause) {
            // The current network forbids downloads, so don't keep it running.
            // A boot-time startActive === false alone doesn't restart it: that
            // only defers starting new downloads.
            revival = Revival.Restart;
            break;
          }
          // Since we're already downloading, make sure the client at least
          // gets a notification that it's started.
          this.handlers?.onBegin?.(spec.url, task.bytesTotal);
          break;
        case "PAUSED":
          if (!this.followsNetworkRule(task)) {
            revival = Revival.Restart;
            break;
          }
          this.handlers?.onBegin?.(spec.url, task.bytesTotal);
          break;
        case "DONE":
          if (await RNFS.exists(spec.path)) {
            spec.finished = true;
            await this.kvfs.write(this.keyFromId(spec.id), spec);
            this.handlers?.onBegin?.(spec.url, task.bytesTotal);
            this.handlers?.onDone?.(spec.url, spec.path);
            revival = Revival.Discard;
          } else {
            // The OS thinks it's done, yet the file isn't on disk, so we
            // download it again.
            revival = Revival.Restart;
          }
          break;
        case "STOPPED":
          revival = Revival.Restart;
          break;
        case "FAILED":
        default:
          if (httpStatusFromErrorCode(task.errorCode) === undefined) {
            // It failed while the app was closed, e.g. because iOS cancels
            // downloads when the user swipes the app away. Start it again right
            // away rather than wait for the retry timer.
            revival = Revival.Restart;
            break;
          }
          this.recordFailure(
            spec.url,
            task.id,
            "unknown error while backgrounded",
            task.errorCode
          );
          revival = Revival.Discard;
          break;
      }

      if (revival === Revival.Keep) {
        this.addTask(spec.url, task);
        if (this.active && task.state === "PAUSED") {
          // A revived task can come back PAUSED (e.g. paused by the OS while
          // backgrounded). If the queue is active, resume it so it doesn't
          // stay paused forever -- nothing else in init will restart it.
          await task.resume();
        }
      } else {
        // Downloader docs say every task needs to be paused or stopped. Stop
        // before any restart: the new task reuses this id, so stopping
        // afterwards would cancel the new download instead.
        // A Restart leaves the spec pending, for init() to start.
        await task.stop();
      }
    } else {
      if (this.isTaskDownloading(task)) {
        // Await this so the unlink() below (for lazy-delete revivals) can't
        // race a native write that's still in flight.
        await task.stop();
      }

      if (!spec) {
        return;
      }

      // Given logic in the bigger "if" above, only unfinished lazy-deletes
      // should pass this.
      if (spec.finished) {
        if (spec.createTime > 0) {
          // Notify handlers about already-finished specs
          this.handlers?.onBegin?.(spec.url, task.bytesTotal);
          this.handlers?.onDone?.(spec.url, spec.path);
        }
      } else {
        // There might be a partially downloaded file on disk. We need to get
        // rid of it in case a lazy-delete spec is revived, at which point an
        // existing file on disk will be taken to be a successfully downloaded
        // one.
        await this.unlinkQuietly(spec.path);
      }
    }
  }

  /**
   * Makes sure, if a spec thinks it's finished, that the file which backs it
   * actually exists. If that file doesn't exist, we set finished === false.
   * @returns true if spec is finished and the file exists
   */
  private async reconcileFinishStateWithFile(spec: Spec) {
    if (spec.finished) {
      // Once in a while we think the spec is finished but the file isn't
      // on disk. A moved home directory used to cause this (see
      // rebaseSpecPath), but files can still get flushed, e.g. in the
      // simulator when XCode installs a new build.
      const exists = await RNFS.exists(spec.path);

      if (exists) {
        return;
      }

      spec.finished = false; // We're not really finished, it seems.
      await this.kvfs.write(this.keyFromId(spec.id), spec);
    }
  }

  /**
   * Specs store absolute paths, but iOS can move an app's home directory
   * (e.g. `.../Application/<UUID>/Documents`) when a new build is installed
   * over an old one, including TestFlight and App Store updates. The files move
   * along with it, so a stale path doesn't mean the file is gone. Every file we
   * download lives directly in our domain's directory, named by spec id (plus
   * any extension), so we rebuild the path onto the current directory and
   * persist it if it changed.
   */
  private async rebaseSpecPath(spec: Spec) {
    // Spec.path is typed as a string, but guard against corrupt records.
    const filename = spec.path ? filenameFromPath(spec.path) : "";
    const [basename, storedExtension] = splitFilenameFromExtension(filename);
    // Keep the stored extension when the filename is ours, even if urlToPath
    // would now give a different one. Otherwise fall back to the path we'd
    // assign today.
    const extension =
      basename === spec.id ? storedExtension : this.extensionFromUri(spec.url);

    await this.setSpecPath(spec, this.pathFromId(spec.id, extension));
  }

  /**
   * Points a spec at a new path and saves it, if the path changed. Saving can
   * fail (e.g. on a full disk) without harm: init() rebuilds every path anyway,
   * so the next launch tries again. So we keep the new path in memory and never
   * throw.
   */
  private async setSpecPath(spec: Spec, path: string) {
    if (spec.path === path) {
      return;
    }
    spec.path = path;
    try {
      await this.kvfs.write(this.keyFromId(spec.id), spec);
    } catch {
      // See above: retried on the next init().
    }
  }

  private isTaskDownloading(task: DownloadTask) {
    return ["DOWNLOADING", "PAUSED"].includes(task.state);
  }

  private extensionFromUri(uri: string) {
    const path = this.urlToPath?.(uri);

    return path ? splitFilenameFromExtension(filenameFromPath(path))[1] : "";
  }

  private async getDirFilenames() {
    try {
      return await RNFS.readdir(this.getDomainedBasePath());
    } catch {
      // expected error when the directory doesn't exist
    }
    return [];
  }

  private getDomainedBasePath(): string {
    return `${basePath()}/${this.domain}`;
  }

  private pathFromId(id: string, extension: string) {
    return this.pathFromFilename(
      extension.length > 0 ? `${id}.${extension}` : id
    );
  }

  private pathFromFilename(filename: string) {
    return `${this.getDomainedBasePath()}/${filename}`;
  }

  /**
   * Deletes a file we no longer need, best effort: it may already be gone, and
   * init() sweeps anything else left over on the next launch.
   */
  private async unlinkQuietly(path: string) {
    try {
      await RNFS.unlink(path);
    } catch {
      // Expected for missing files.
    }
  }

  private keyFromId(id: string) {
    return `/${this.domain}/${id}`;
  }

  /**
   * Should be run on every public method
   */
  private verifyInitialized() {
    if (!this.inited) {
      throw new Error("DownloadQueue not initialized");
    }
  }
}

function filenameFromPath(path: string): string {
  return path.substring(path.lastIndexOf("/") + 1);
}

function splitFilenameFromExtension(filename: string): [string, string] {
  const parts = filename.split(".");

  if (parts.length > 1) {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const extension = parts.pop()!;

    return [parts.join("."), extension];
  }
  return [filename, ""];
}

function roundToNextMinute(timestamp: number) {
  return Math.ceil(timestamp / 60000) * 60000;
}

function basePath() {
  return `${RNFS.DocumentDirectoryPath}/DownloadQueue`;
}
