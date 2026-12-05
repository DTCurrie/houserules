/** Aligns a small table into monospace lines, each indented two spaces. */
export function renderTable(
  headers: string[],
  rows: (string | number)[][],
): string[] {
  const widths = headers.map((header, i) => {
    let width = header.length;
    for (const row of rows) {
      width = Math.max(width, String(row[i] ?? '').length);
    }
    return width;
  });
  function line(cells: readonly (string | number)[]) {
    return `  ${cells.map((cell, i) => String(cell).padEnd(widths[i] ?? 0)).join('  ')}`;
  }
  return [
    line(headers),
    line(widths.map((width) => '-'.repeat(width))),
    ...rows.map(line),
  ];
}
