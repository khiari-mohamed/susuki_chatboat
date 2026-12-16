const fs = require('fs');
const before = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const after = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const changed = [];
for (const phrase of Object.keys(before)) {
  const b = before[phrase] || [];
  const a = after[phrase] || [];
  if (b[0] !== a[0]) changed.push(`${phrase}:  ${b[0] ?? '-'}  ->  ${a[0] ?? '-'}`);
}
console.log(`${Object.keys(before).length} phrases, top result changed for ${changed.length}`);
console.log(changed.join('\n'));
