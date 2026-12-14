export const meta = {
  name: 'count-lines',
  description: 'Count lines in math.js and README.md with two parallel agents',
  phases: [{ title: 'Count' }],
};

const ROOT = '/work/accept-project';
const FILES = ['math.js', 'README.md'];
const SCHEMA = {
  type: 'object',
  properties: { file: { type: 'string' }, lines: { type: 'integer' } },
  required: ['file', 'lines'],
};

phase('Count');
const results = await parallel(
  FILES.map(
    (f) => () =>
      agent(
        `Count the lines in ${ROOT}/${f} (e.g. with \`wc -l\`). Do not modify any files. Return the file name and its line count.`,
        { label: `count:${f}`, phase: 'Count', schema: SCHEMA, effort: 'low' },
      ),
  ),
);
return results.filter(Boolean);
