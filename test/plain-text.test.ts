import { expect, test } from 'bun:test'
import { plainText } from '../src/lib/plain-text'

test('control characters become spaces, direction controls go, and long text is cut', () => {
  expect(plainText('USDC\n  To: 0xabc')).toBe('USDC To: 0xabc')
  expect(plainText('\u001b[31mred\u001b[0m')).toBe('[31mred [0m')
  expect(plainText('a\tb\u0007c\u009bd')).toBe('a b c d')
  // RIGHT-TO-LEFT OVERRIDE would show "exe.txt" as "txt.exe".
  expect(plainText('file\u202etxt.exe')).toBe('filetxt.exe')
  expect(plainText('x'.repeat(30), 10)).toBe(`${'x'.repeat(9)}…`)
  expect(plainText('Tether USD ₮ 日本')).toBe('Tether USD ₮ 日本')
})
