export function make() {
	return async () => {
		try {
			work();
			return undefined;
		} catch {
			log("failed");
			return { cancel: true };
		}
	};
}
export const other = 1;
export interface Shape {
	kind: string;
}
