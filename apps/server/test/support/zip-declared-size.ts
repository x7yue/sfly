const u32 = (view: DataView, at: number) => view.getUint32(at, true);

export function declareSize(archive: Uint8Array, name: string, size: number): Uint8Array {
	const copy = archive.slice();
	const view = new DataView(copy.buffer);
	const target = new TextEncoder().encode(name);
	for (let at = 0; at + 46 < copy.length; at++) {
		const local = u32(view, at) === 0x04034b50;
		const central = u32(view, at) === 0x02014b50;
		if (!local && !central) continue;
		const nameAt = at + (local ? 30 : 46);
		const nameLength = view.getUint16(at + (local ? 26 : 28), true);
		const same =
			nameLength === target.length && target.every((byte, i) => copy[nameAt + i] === byte);
		if (same) view.setUint32(at + (local ? 22 : 24), size, true);
	}
	return copy;
}
