import { Notice } from 'obsidian';

import PromiseWorker from 'promise-worker';

export const DISALLOWED_FILENAME_CHARACTERS_RE = /[*"\\/<>:|?]/g;

/**
 * Spawn a Web Worker from a bundled source string. This avoids having to ship
 * a separate worker file with the plugin: the worker code is embedded in
 * `main.js` at build time.
 */
export function createBlobWorker(workerSource: string): Worker {
  const blob = new Blob([workerSource], { type: 'text/javascript' });
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url);
  // The worker holds its own reference to the script; the URL can be revoked.
  URL.revokeObjectURL(url);
  return worker;
}

/**
 * Manages a category of notices to be displayed in the UI. Prevents multiple
 * notices being shown at the same time.
 */
export class Notifier {
  static DISAPPEARING_CLASS = 'mod-disappearing';
  currentNotice?: Notice;
  mutationObserver?: MutationObserver;

  constructor(public defaultMessage: string) {}

  unload(): void {
    this.hide();
  }

  /**
   * @returns true if the notice was shown, and false otherwise
   */
  show(message?: string): boolean {
    message = message || this.defaultMessage;
    if (this.currentNotice) return false;

    const notice = new Notice(message);
    this.currentNotice = notice;

    // Set up mutation observer to watch for when the notice disappears.
    this.mutationObserver?.disconnect();
    this.mutationObserver = new MutationObserver((changes, observer) => {
      const isDisappearing = changes.some((change) => {
        const el = change.target as HTMLElement;
        return (
          change.type == 'attributes' &&
          el.hasClass(Notifier.DISAPPEARING_CLASS)
        );
      });
      if (isDisappearing) {
        this.currentNotice = undefined;
        observer.disconnect();
        this.mutationObserver = undefined;
      }
    });
    this.mutationObserver.observe(notice.messageEl.parentElement ?? notice.messageEl, {
      attributeFilter: ['class'],
    });
    return true;
  }

  hide(): void {
    this.currentNotice?.hide();
    this.mutationObserver?.disconnect();

    this.currentNotice = undefined;
    this.mutationObserver = undefined;
  }
}

/**
 * Manages a Worker, recording its state and optionally preventing
 * message postings before responses to prior messages have been received.
 */
export class WorkerManager {
  private worker: PromiseWorker;
  options: WorkerManagerOptions;

  /**
   * Only relevant when `blockingChannel` option is true.
   * Then this property is true iff the worker is currently processing a
   * received message, and has not yet posted a response.
   */
  blocked = false;

  constructor(private _worker: Worker, options: WorkerManagerOptions) {
    this.worker = new PromiseWorker(_worker);
    this.options = { ...workerManagerDefaultOptions, ...options };
  }

  /**
   * Attempt to post a message to the worker and return a promise response.
   *
   * If `blockingChannel` option is true and the channel is currently blocked,
   * the message will be discarded and an error will be thrown.
   */
  async post<TResult = unknown, TInput = unknown>(
    msg: TInput,
  ): Promise<TResult> {
    if (this.options.blockingChannel && this.blocked) {
      throw new WorkerManagerBlocked();
    }

    this.blocked = true;
    try {
      return await this.worker.postMessage<TResult, TInput>(msg);
    } finally {
      this.blocked = false;
    }
  }

  /**
   * Terminate the underlying worker thread.
   */
  terminate(): void {
    this._worker.terminate();
  }
}

export class WorkerManagerBlocked extends Error {
  constructor() {
    super('WorkerManager: discarded message because channel is blocked');
    Object.setPrototypeOf(this, WorkerManagerBlocked.prototype);
  }
}

export interface WorkerManagerOptions {
  /**
   * If true, treat the worker channel as blocking -- when the worker receives
   * a message, no other messages can be sent until the worker sends a message.
   * Messages which are sent during the blocking period will be discarded.
   */
  blockingChannel: boolean;
}

const workerManagerDefaultOptions: WorkerManagerOptions = {
  blockingChannel: false,
};
