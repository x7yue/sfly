export function run(globalThis: { setTimeout(run: () => void): void }): void {
	globalThis.setTimeout(() => undefined);
}
