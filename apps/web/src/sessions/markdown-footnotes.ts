/** 脚注的标题和「回到正文」的说明：默认是英文，页面是中文的。 */
export const FOOTNOTES = {
	footnoteLabel: "脚注",
	footnoteBackLabel: (referenceIndex: number, rereferenceIndex: number) =>
		`回到正文第 ${referenceIndex + 1} 处${rereferenceIndex > 1 ? `（第 ${rereferenceIndex} 次引用）` : ""}`,
};
