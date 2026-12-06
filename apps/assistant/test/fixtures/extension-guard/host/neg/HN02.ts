export const flags = { on: true, once: false };
export class Box {
	once(): number {
		return 1;
	}
}
export function read(signal: { aborted: boolean }): boolean {
	return signal.aborted;
}
