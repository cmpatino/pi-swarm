// Where the UI gets swarm state: fixtures for `/swarm demo`, or the controller for a real run.
import { fixtureSnapshot, type Scene } from "./fixtures/gguf-peek.ts";
import type { HostedModel, SwarmPlan, SwarmSnapshot } from "./types.ts";

export interface SwarmSource {
	snapshot(): SwarmSnapshot | undefined;
	subscribe(listener: () => void): () => void;
}

export class FixtureSource implements SwarmSource {
	private snap: SwarmSnapshot | undefined;
	private listeners = new Set<() => void>();
	scene: Scene | undefined;

	constructor(private model?: HostedModel) {}

	snapshot(): SwarmSnapshot | undefined {
		return this.snap;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(): void {
		for (const l of this.listeners) l();
	}

	/** Jump to a canned scene. A plan, if given, replaces the fixture's (e.g. after brief edits). */
	setScene(scene: Scene, opts: { goal?: string; plan?: SwarmPlan } = {}): SwarmSnapshot {
		const snap = fixtureSnapshot(scene, opts.goal ?? opts.plan?.goal, this.model);
		if (opts.plan) snap.plan = opts.plan;
		this.scene = scene;
		this.snap = snap;
		this.emit();
		return snap;
	}

	/** Mark one member stopped, or the whole swarm. */
	stop(member?: string): boolean {
		const snap = this.snap;
		if (!snap) return false;
		if (member) {
			const m = snap.members.find((x) => x.id === member);
			if (!m || m.role === "coordinator" || m.role === "monitor") return false;
			m.state = "stopped";
			m.activity = "stopped by you";
			m.flagged = false;
			if (snap.stall?.member === member) {
				snap.stall = undefined;
				snap.phase = "running";
			}
		} else {
			snap.phase = "stopped";
			snap.stall = undefined;
			for (const m of snap.members) {
				if (m.role === "worker" || m.role === "verifier") {
					m.state = "stopped";
					m.flagged = false;
				}
			}
		}
		this.emit();
		return true;
	}

	clear(): void {
		this.snap = undefined;
		this.scene = undefined;
		this.emit();
	}
}
