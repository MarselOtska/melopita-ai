/** Evict the least recently used values first. Weight is measured by the caller
 * (for snapshots, the JSON byte length, not an estimate of the JS heap). */
export class RecentCache<T> {
    private readonly entries = new Map<string, { value: T; weight: number }>();
    private total = 0;

    constructor(private readonly limit: number, private readonly budget = Infinity) {}

    get(key: string) {
        const entry = this.entries.get(key);
        if (!entry) return;
        this.entries.delete(key);
        this.entries.set(key, entry);
        return entry.value;
    }

    set(key: string, value: T, weight = 1) {
        const prior = this.entries.get(key);
        if (prior) {
            this.total -= prior.weight;
            this.entries.delete(key);
        }
        if (weight > this.budget) return;
        this.entries.set(key, { value, weight });
        this.total += weight;
        while (this.entries.size > this.limit || this.total > this.budget) {
            const oldest = this.entries.keys().next().value!;
            this.total -= this.entries.get(oldest)!.weight;
            this.entries.delete(oldest);
        }
    }
}
