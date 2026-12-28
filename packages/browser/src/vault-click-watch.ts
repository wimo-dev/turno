interface ClosePage {
  once(event: "close", listener: () => void): unknown;
  off(event: "close", listener: () => void): unknown;
}

interface Disposable {
  dispose(): Promise<void> | void;
}

interface Entry<T extends Disposable> {
  page: ClosePage;
  key: string;
  stamp: string;
  watch: T;
  close(): void;
}

/** Owns one click watch and its close listener per page and session. */
export class VaultClickWatches<T extends Disposable = Disposable> {
  private readonly entries = new Set<Entry<T>>();

  get size(): number {
    return this.entries.size;
  }

  values(): T[] {
    return [...this.entries].map((entry) => entry.watch);
  }

  async replace(page: ClosePage, key: string, stamp: string, create: () => T): Promise<T> {
    const existing = [...this.entries].find((entry) => entry.page === page && entry.key === key);
    if (existing?.stamp === stamp) return existing.watch;
    if (existing) {
      this.entries.delete(existing);
      page.off("close", existing.close);
      await existing.watch.dispose();
    }
    const watch = create();
    const entry: Entry<T> = {
      page,
      key,
      stamp,
      watch,
      close: () => {
        this.entries.delete(entry);
        void watch.dispose();
      },
    };
    this.entries.add(entry);
    page.once("close", entry.close);
    return watch;
  }
}
