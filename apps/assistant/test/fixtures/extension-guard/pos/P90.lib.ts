export function make() {
	return async () => {
		try {
			work();
			return undefined;
		} catch {
			return { cancel: true };
		}
	};
}
make = () => async () => {
	work();
};
