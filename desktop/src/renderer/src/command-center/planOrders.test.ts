import { expect, test } from 'vitest';
import { readOrder, withoutOrderBlocks } from './planOrders';

const order = `
---
model: auto
kind: file
files:
- src/orders.js
- test/orders.test.js
read:
- src/cart.js
verify: npm test
vertical: v02-backend
---
GOAL: orders accept a discount code.
1. Change \`src/orders.js\`.
CHECK:
- \`npm test\` passes.`;

test('an order is read as goal, files, check and specialist', () => {
  expect(readOrder(order)).toMatchObject({
    goal: 'orders accept a discount code.',
    files: ['src/orders.js', 'test/orders.test.js'],
    verify: 'npm test',
    vertical: 'v02-backend',
  });
});

test('the reply loses the order blocks and keeps everything else', () => {
  const reply = `Here is the plan.\n\n\`\`\`\n${order}\n\`\`\`\n\n\`\`\`js\nconst a = 1;\n\`\`\``;
  expect(withoutOrderBlocks(reply)).toBe('Here is the plan.\n\n```js\nconst a = 1;\n```');
});
