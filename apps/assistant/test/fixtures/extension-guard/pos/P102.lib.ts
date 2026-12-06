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
make = () => async () => {
	work();
};
