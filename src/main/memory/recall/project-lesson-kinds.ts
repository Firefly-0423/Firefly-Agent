/** Small host-owned vocabulary. Neither raw diffs nor runner output are learned instructions. */
export const repairGuidance = {
  "remove-bom": "配置文本若因 UTF-8 BOM 校验失败，确认同类配置的编码约定，再移除开头 BOM 并复验。",
  "import-case": "相对导入路径需与本地文件名的大小写完全相同；类型检查前先比对磁盘上的确切名称。",
  "lf-contract": "该类文件采用 LF 结尾；先检查并仅规范换行，避免在格式检查中重复引入 CRLF。",
  "crlf-contract": "该类文件采用 CRLF 结尾；按同一项目验证的换行约定检查，不要无意改成 LF。",
  "fixture-types": "测试夹具保留已有键集，并按当前断言核对标量字段类型，不要用文本替代数字或布尔值。",
  "typed-literal": "值与明确声明的类型不一致时，应核对输入并修正值，然后重跑同一类型检查。",
} as const;
export type RepairLessonKind = keyof typeof repairGuidance;
export function isRepairLessonKind(value:unknown):value is RepairLessonKind{
  return typeof value==="string"&&Object.hasOwn(repairGuidance,value);
}
