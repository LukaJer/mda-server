
interface PollOutcome {
    hasMore: boolean;
    finished: boolean;
    settled: boolean;
}

export class MeasurementPlotter {
    interval_id: any
    start_datetime: Date
    end_datetime: Date | null
    measurements: Map<string, any>
    previous_measurement: any
    url_endpoint_type: string
    private isPolling: boolean = false;
    private baseInterval: number = 1000;
    private maxInterval: number = 10000;
    private currentInterval: number = this.baseInterval;
    private pollGeneration: number = 0;
    private abortController: AbortController | null = null;
    private historicalRetries: number = 0;
    private static readonly MAX_HISTORICAL_RETRIES = 3;
    private nextCursorIso: string | null = null;
    public isCatchingUp: boolean = false;
    public onFinished?: () => void;
    public onBatch?: (totalCount: number, isCatchingUp: boolean) => void;
    public onPollSettled?: () => void;



    constructor(start_datetime: Date, end_datetime: Date | null, url_endpoint_type: string) {
      if (new.target === MeasurementPlotter) {
        throw new TypeError("Cannot construct Abstract instances directly");
      }
      this.interval_id = null;
      this.start_datetime = start_datetime;
      this.end_datetime = end_datetime;
      this.measurements = new Map();
      this.previous_measurement = null;
      
      this.url_endpoint_type = url_endpoint_type;
    }

    static parseDateTime(value: unknown): number {
        if (value instanceof Date) {
            return value.getTime();
        }
        if (typeof value !== 'string') {
            return NaN;
        }
        const normalized = value.trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/, '$1T$2');
        return Date.parse(normalized);
    }

    private static isHasMoreHeader(header: string | null): boolean {
        if (header === null) return false;
        const norm = header.trim().toLowerCase();
        return norm === '1' || norm === 'true';
    }

    protected getStartParam(): string {
        return this.nextCursorIso ?? MeasurementPlotter.formatToISODateTime(this.start_datetime);
    }

    protected setStartDateTime(dt: Date): void {
        this.start_datetime = dt;
        this.nextCursorIso = null;
    }
    
    startPlotting(interval: number): void {
        this.stopPlotting();
        this.isPolling = true;
        const gen = ++this.pollGeneration;
        this.baseInterval = interval;
        this.currentInterval = this.baseInterval;
        this.historicalRetries = 0;

        const poll = async () => {
            if (!this.isPolling || gen !== this.pollGeneration) return;

            const pollStart = performance.now();
            const ctrl = new AbortController();
            this.abortController = ctrl;

            try {
                const outcome = await this.pollOnce(ctrl.signal);
                if (!this.isPolling || gen !== this.pollGeneration) return;
                if (outcome.settled) {
                    this.onPollSettled?.();
                }
                if (outcome.finished) {
                    this.stopPlotting();
                    this.onFinished?.();
                    return;
                }
                // Fetch remaining backlog batches immediately without waiting (both finished and catching-up live campaigns)
                this.currentInterval = (this.end_datetime !== null || outcome.hasMore) ? 0 : this.baseInterval;
            } catch (error) {
                if (!this.isPolling || gen !== this.pollGeneration || (error as any)?.name === 'AbortError' || ctrl.signal.aborted) {
                    return;
                }
                this.isCatchingUp = false;
                if (this.end_datetime !== null) {
                    const isTransient = (error as any)?.isTransient !== undefined
                        ? Boolean((error as any).isTransient)
                        : true;
                    if (isTransient && this.historicalRetries < MeasurementPlotter.MAX_HISTORICAL_RETRIES) {
                        this.historicalRetries += 1;
                        this.currentInterval = 500 * this.historicalRetries;
                        console.warn(
                            `Transient error polling "${this.url_endpoint_type}" (retry ${this.historicalRetries}/${MeasurementPlotter.MAX_HISTORICAL_RETRIES}) in ${this.currentInterval}ms`,
                            error
                        );
                    } else {
                        this.onPollSettled?.();
                        this.stopPlotting();
                        this.onFinished?.();
                        return;
                    }
                } else {
                    this.onPollSettled?.();
                    this.currentInterval = Math.min(Math.max(this.currentInterval, this.baseInterval) * 2, this.maxInterval); // Exponential backoff
                    console.error('Error polling "' + this.url_endpoint_type + '" data. Next poll in ' + this.currentInterval / 1000 + 's', error);
                }
            } finally {
                if (this.abortController === ctrl) {
                    this.abortController = null;
                }
            }

            if (this.isPolling && gen === this.pollGeneration) {
                const elapsed = performance.now() - pollStart;
                const delay = this.currentInterval === 0 ? 0 : Math.max(0, this.currentInterval - elapsed);
                this.interval_id = setTimeout(poll, delay);
            }
        };
        poll();
    }

    stopPlotting(): void {
        this.pollGeneration++;
        this.isPolling = false;
        this.isCatchingUp = false;
        if (this.interval_id) {
            clearTimeout(this.interval_id);
            this.interval_id = null;
        }
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
        }
    }

    private async pollOnce(signal?: AbortSignal): Promise<PollOutcome> {
        const response = await fetch(this.getRequestUrl(), signal ? { signal } : undefined);
        if (signal?.aborted) {
            return { hasMore: false, finished: false, settled: false };
        }

        const hasMoreHeader = response.headers.get('X-Has-More');
        const nextStartHeader = response.headers.get('X-Next-Start');
        const hasMoreFromHeader = hasMoreHeader !== null
            ? MeasurementPlotter.isHasMoreHeader(hasMoreHeader)
            : null;
        const prevCursorIso = this.nextCursorIso;

        if (response.status === 412) {
            this.historicalRetries = 0;
            if (hasMoreFromHeader && nextStartHeader) {
                const nextMs = MeasurementPlotter.parseDateTime(nextStartHeader);
                if (!Number.isNaN(nextMs) && nextMs >= this.start_datetime.getTime() && nextStartHeader !== prevCursorIso) {
                    if (nextMs > this.start_datetime.getTime()) {
                        this.start_datetime = new Date(nextMs);
                    }
                    this.nextCursorIso = nextStartHeader;
                    this.isCatchingUp = true;
                    return { hasMore: true, finished: false, settled: false };
                }
            }
            this.isCatchingUp = false;
            return {
                hasMore: false,
                finished: this.end_datetime !== null,
                settled: true,
            };
        }

        if (!response.ok) {
            const isTransient = response.status >= 500 || response.status === 429 || response.status === 408;
            const err = new Error(`HTTP ${response.status} while polling ${this.url_endpoint_type}`);
            (err as any).isTransient = isTransient;
            throw err;
        }

        this.historicalRetries = 0;
        const data = await response.json();
        if (signal?.aborted) {
            return { hasMore: false, finished: false, settled: false };
        }

        const rows = Array.isArray(data) ? data : [];
        const prevStartMs = this.start_datetime.getTime();
        // Server Request.DEFAULT_LIMIT is 2000 (interpolation may drop a few unlocated points)
        let hasMore = hasMoreFromHeader !== null
            ? hasMoreFromHeader
            : rows.length >= 1500;

        this.isCatchingUp = hasMore;

        const prevSize = this.measurements.size;
        try {
            this.plotData(rows);
        } catch (e) {
            if ((e as Error)?.message !== 'No new data available.') {
                throw e;
            }
        }
        const hadNewMeasurements = this.measurements.size > prevSize;

        if (hasMore && nextStartHeader) {
            const nextMs = MeasurementPlotter.parseDateTime(nextStartHeader);
            if (!Number.isNaN(nextMs) && nextMs >= prevStartMs) {
                if (nextMs > this.start_datetime.getTime()) {
                    this.start_datetime = new Date(nextMs);
                }
                if (nextStartHeader !== prevCursorIso) {
                    this.nextCursorIso = nextStartHeader;
                }
            }
        }

        const cursorAdvanced = this.start_datetime.getTime() > prevStartMs
            || (this.nextCursorIso !== null && this.nextCursorIso !== prevCursorIso);
        if (!hadNewMeasurements && hasMore && !cursorAdvanced) {
            hasMore = false;
            this.isCatchingUp = false;
        }

        if (this.end_datetime !== null) {
            const finished = hasMoreHeader !== null
                ? !hasMore
                : (!hasMore && !hadNewMeasurements);
            return {
                hasMore: !finished,
                finished,
                settled: finished,
            };
        }

        return {
            hasMore,
            finished: false,
            settled: !hasMore,
        };
    }
  
    async update(signal?: AbortSignal): Promise<boolean> {
        const outcome = await this.pollOnce(signal);
        return outcome.hasMore;
    }

    plotData(data: any[]): void {
        let new_measurements = false;
        data.forEach((measurement) => {
            if (!this.measurements.has(measurement.datetime)) {
                const ms = MeasurementPlotter.parseDateTime(measurement.datetime);
                if (!Number.isNaN(ms)) {
                    this.setStartDateTime(new Date(ms));
                }
                this.measurements.set(measurement.datetime, measurement);
                this.drawMeasurement(measurement);
                this.previous_measurement = measurement;
                new_measurements = true;
            }
        });

        if (new_measurements) {
            this.onBatchPlotted();
            this.onBatch?.(this.measurements.size, this.isCatchingUp);
        }
    }

    protected onBatchPlotted(): void {}

    drawMeasurement(measurement: any) {
        throw new Error("To be implemented by child!");
    }

    static formatToISODateTime(datetime: Date): string {
        const year = datetime.getFullYear();
        const month = String(datetime.getMonth() + 1).padStart(2, '0'); // Months are zero-based
        const day = String(datetime.getDate()).padStart(2, '0');
        const hours = String(datetime.getHours()).padStart(2, '0');
        const minutes = String(datetime.getMinutes()).padStart(2, '0');
        const seconds = String(datetime.getSeconds()).padStart(2, '0');
        const milliseconds = datetime.getMilliseconds();
        const frac = milliseconds > 0 ? `.${String(milliseconds).padStart(3, '0')}` : '';

        const formatted_string = `${year}-${month}-${day}T${hours}:${minutes}:${seconds}${frac}`;
        return formatted_string;
    }

    getRequestUrl(): string {
        throw new Error("To be implemented by child!");
    }
  }
  