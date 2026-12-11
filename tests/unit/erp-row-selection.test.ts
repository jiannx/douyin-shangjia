import type { Locator } from 'playwright';
import { afterEach, expect, it, vi } from 'vitest';
import { parseSelectedCount, selectExactRows } from '../../src/adapters/midscene-web-adapter.js';

class Checkbox {
  readonly type = 'checkbox';
  constructor(public checked: boolean) {}
}

function fixture(options: { after?: () => void; count?: string } = {}) {
  vi.stubGlobal('HTMLInputElement', Checkbox);
  const data = [
    { id: 'a', checkbox: new Checkbox(true) },
    { id: 'b', checkbox: new Checkbox(false) },
    { id: 'c', checkbox: new Checkbox(true) },
  ];
  const click = vi.fn((index: number, checked: boolean) => { data[index].checkbox.checked = checked; });
  const getAttribute = vi.fn((index: number) => data[index].id);
  const evaluateAll = vi.fn((evaluate: (rows: unknown[], options: unknown) => unknown, args: unknown) => {
    if (evaluateAll.mock.calls.length === 2) options.after?.();
    return evaluate(data.map(row => ({ getAttribute: () => row.id, querySelectorAll: () => [row.checkbox] })), args);
  });
  const rows = {
    evaluateAll,
    nth: vi.fn(index => ({
      getAttribute: () => getAttribute(index),
      locator: () => ({ setChecked: (checked: boolean) => click(index, checked) }),
    })),
  };
  const count = { innerText: vi.fn(async () => options.count ?? ' 2 ') };
  const run = (ids = ['a', 'b', 'c']) => selectExactRows(
    rows as unknown as Locator, ids, new Set(['a', 'b']), 'data-id', 'input[type=checkbox]', count as unknown as Locator,
  );
  return { run, data, rows, click, count, getAttribute };
}

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['2', 2], ['已选1条', 1], ['已选 3 件', 3], ['选中4项', 4],
  ['1 / 2', null], ['已选1条(共2条)', null], ['', null],
] as const)('解析抖店已选计数 %j', (text, expected) => {
  expect(parseSelectedCount(text)).toBe(expected);
});

it('通过抖店复选框外层 label 点击切换选中态', async () => {
  vi.stubGlobal('HTMLInputElement', Checkbox);
  const data = [{ id: 'a', input: new Checkbox(false) }];
  const label = { querySelectorAll: () => [data[0].input] };
  const click = vi.fn(() => { data[0].input.checked = true; });
  const rows = {
    evaluateAll: vi.fn((evaluate: (rows: unknown[], options: unknown) => unknown, args: unknown) =>
      evaluate([{ getAttribute: () => 'a', querySelectorAll: () => [label] }], args)),
    nth: () => ({ getAttribute: () => 'a', locator: () => ({
      evaluate: async () => true,
      locator: () => ({ isChecked: async () => data[0].input.checked }),
      click,
      setChecked: vi.fn(),
    }) }),
  };
  const count = { innerText: async () => '已选1条' };
  await selectExactRows(rows as unknown as Locator, ['a'], new Set(['a']), 'data-id', 'label.ecom-g-checkbox-wrapper', count as unknown as Locator);
  expect(click).toHaveBeenCalledWith({ timeout: 5000 });
});

it('批读两次并且只点击状态有差异的行', async () => {
  const { run, rows, click, count } = fixture();
  await run();
  expect(rows.evaluateAll).toHaveBeenCalledTimes(2);
  expect(rows.nth.mock.calls).toEqual([[1], [2], [0], [1], [2]]);
  expect(click.mock.calls).toEqual([[1, true], [2, false]]);
  expect(count.innerText).toHaveBeenCalledTimes(1);
});

it('初始列表与预期不符时拒绝所有点击', async () => {
  const { run, click } = fixture();
  await expect(run(['a', 'c', 'b'])).rejects.toThrow('ERP 商品列表发生变化');
  expect(click).not.toHaveBeenCalled();
});

it('改动前重新验证差异行的 ID', async () => {
  const { run, click, getAttribute } = fixture();
  getAttribute.mockReturnValueOnce('other');
  await expect(run()).rejects.toThrow('ERP 商品列表发生变化');
  expect(click).not.toHaveBeenCalled();
});

it.each(['length', 'id', 'checked'] as const)('最终批读发现 %s 不符时拒绝继续', async field => {
  const setup = fixture({ after: () => {
    if (field === 'length') setup.data.pop();
    if (field === 'id') setup.data[0].id = 'unexpected';
    if (field === 'checked') setup.data[0].checkbox.checked = false;
  } });
  await expect(setup.run()).rejects.toThrow(field === 'length' ? 'ERP 商品列表发生变化' : 'ERP 选中项与目标商品不一致');
  expect(setup.count.innerText).not.toHaveBeenCalled();
});

it('全局选中计数包含其他页面商品时拒绝继续', async () => {
  await expect(fixture({ count: '3' }).run()).rejects.toThrow('ERP 全局选中数与目标商品数量不一致');
});
