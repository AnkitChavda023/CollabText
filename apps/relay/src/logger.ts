export type Logger = (event: string, fields?: Record<string, unknown>) => void;

export const jsonLogger: Logger = (event, fields = {}) => {
  console.log(
    JSON.stringify({ time: new Date().toISOString(), event, ...fields }),
  );
};

export const silentLogger: Logger = () => {};

export class Metrics {
  private readonly counters = new Map<string, number>();

  public increment(name: string, amount = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + amount);
  }

  public set(name: string, value: number): void {
    this.counters.set(name, value);
  }

  public snapshot(): Record<string, number> {
    return Object.fromEntries(this.counters);
  }
}
