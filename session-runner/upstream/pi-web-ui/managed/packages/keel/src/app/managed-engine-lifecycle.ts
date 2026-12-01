import type { ClientRuntime } from "./client-runtime.js";
import { drainManagedWriters } from "./managed-drain.js";
import { ManagedRunAccounting } from "./managed-run-accounting.js";
import { openManagedRun, trackManagedSetup, type ManagedRunInput } from "./managed-run-bridge.js";

export interface ManagedEngineHost {
	readonly runtimes: ReadonlyMap<string, ClientRuntime>;
	activeConversations(): number;
	pendingMessages(): number;
	recordInterruptedRuns(): void;
}

export class ManagedEngineLifecycle {
	readonly accounting = new ManagedRunAccounting();
	private quiescedSince: number | undefined;
	private drainFlight: Promise<{ ok: boolean; error?: string }> | undefined;
	private drainFailed = false;
	private admissionGeneration = 0;

	constructor(private readonly host: ManagedEngineHost) {}

	completedTurns(): number { return this.accounting.completedTurns(); }
	activeTools(): number { return this.accounting.activeTools(); }
	trackSetup<T>(flight: Promise<T>): Promise<T> { return trackManagedSetup(this.pendingAttaches, flight); }
	private readonly pendingAttaches = new Set<Promise<unknown>>();

	openManagedRun(clientId: string, input: ManagedRunInput) {
		const generation = this.admissionGeneration;
		const flight = openManagedRun(this.host.runtimes.get(clientId), input, () => !this.isQuiesced() && generation === this.admissionGeneration);
		return this.trackSetup(flight);
	}
	managedAdmission(): () => boolean {
		const generation = this.admissionGeneration;
		return () => !this.isQuiesced() && generation === this.admissionGeneration;
	}
	reset(): void { this.quiescedSince = undefined; }
	isQuiesced(): boolean { return this.quiescedSince !== undefined; }
	quiesce(timeoutMs = 5000): Promise<{ ok: boolean; error?: string }> {
		this.admissionGeneration += 1;
		this.quiescedSince ??= Date.now();
		if (this.drainFlight) return this.drainFlight;
		this.drainFlight = drainManagedWriters({
			timeoutMs,
			stop: [async () => {
				await Promise.allSettled([...this.pendingAttaches]);
				this.host.recordInterruptedRuns();
				const results = await Promise.all([...this.host.runtimes.values()].map((runtime) => runtime.quiesce(timeoutMs)));
				if (results.some((ok) => !ok)) throw new Error("runtime_drain_failed");
			}],
			isIdle: () => this.pendingAttaches.size === 0 && this.host.activeConversations() === 0 && this.accounting.activeTools() === 0 && this.host.pendingMessages() === 0,
		}).then((ok) => {
			this.drainFailed ||= !ok;
			return ok ? { ok: true } : { ok: false, error: "quiesce_timeout" };
		})
			.finally(() => { this.drainFlight = undefined; });
		return this.drainFlight;
	}
	unquiesce(): void {
		if (this.drainFlight) throw new Error("quiesce_in_progress");
		if (this.drainFailed) throw new Error("quiesce_failed_restart_required");
		for (const runtime of this.host.runtimes.values()) runtime.unquiesce();
		this.quiescedSince = undefined;
	}
	quiesceInfo(): { quiesced: boolean; quiescedSince?: number } {
		const at = this.quiescedSince;
		return at === undefined ? { quiesced: false } : { quiesced: true, quiescedSince: at };
	}
}
