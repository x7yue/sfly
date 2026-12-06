import proc from "process";
export function stop(): void {
	proc.exit(1);
}
