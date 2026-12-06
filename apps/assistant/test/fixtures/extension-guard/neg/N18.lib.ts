export function make(deps: unknown) {
	return async () => {
		try {
			work();
			return undefined;
		} catch {
			return { cancel: true };
		}
	};
}
