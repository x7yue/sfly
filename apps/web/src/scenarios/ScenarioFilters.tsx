import { FilterChip } from "@/components/ui/small-parts";
import type { ScenarioFilter, ScenarioFilterChip } from "./list-model";

/**
 * 04-A 的筛选 chip 行：全部 / 草稿 / 已发布 / 收藏，单选。
 * 开关两态与计数都在 FilterChip（#1399）里：开 selection + accent 边 + accent-hover，关 raised + border + fg-2。
 */
export function ScenarioFilterChips({
	chips,
	onSelect,
}: {
	chips: readonly ScenarioFilterChip[];
	onSelect: (id: ScenarioFilter) => void;
}) {
	return (
		<fieldset
			aria-label="筛选场景"
			className="m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0"
		>
			{chips.map((chip) => (
				<FilterChip
					key={chip.id}
					pressed={chip.pressed}
					count={chip.count}
					onClick={() => onSelect(chip.id)}
				>
					{chip.label}
				</FilterChip>
			))}
		</fieldset>
	);
}
