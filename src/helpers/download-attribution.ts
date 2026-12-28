export interface DownloadAttempt {
  source: string;
  outcome: 'success' | 'empty' | 'failed';
}

export class DownloadTrace {
  private attempts: DownloadAttempt[] = [];
  private results = new WeakMap<object, number>();
  private selected?: number;

  async run<T>(source: string, action: () => Promise<T>, hasMedia: (result: T) => boolean): Promise<T> {
    try {
      const result = await action();
      const success = hasMedia(result);
      const index = this.attempts.push({ source, outcome: success ? 'success' : 'empty' }) - 1;
      if (success && result && typeof result === 'object') this.results.set(result, index);
      return result;
    } catch (error) {
      this.attempts.push({ source, outcome: 'failed' });
      throw error;
    }
  }

  select(result: object): void { this.selected = this.results.get(result); }

  attribution(): DownloadAttribution {
    const winner = this.selected ?? this.attempts.findIndex(a => a.outcome === 'success');
    return {
      source: winner < 0 ? null : this.attempts[winner].source,
      is_fallback: winner > 0,
      attempts: this.attempts.map(a => ({ ...a })),
    };
  }
}

export interface DownloadAttribution {
  source?: string | null;
  is_fallback?: boolean | null;
  attempts?: DownloadAttempt[] | null;
}
