import { expect, it } from 'vitest'
import { askedCommand, askedQuestion, notificationCopy } from '../shared/notificationCopy'

it('finds the question a message asks, not an earlier one, its context or its options', () => {
  const card = '```wherdr\nchoices "80" | "81"\n```'
  expect(askedQuestion(`Is the scope right?\n\nThe checks passed. Which port should it use?\n\n${card}\n\nAnything else?`)).toBe('Which port should it use?')
  expect(askedQuestion(`Which port?\n\nChoose below.\n\n${card}`)).toBe('Which port?')
  expect(askedQuestion('```wherdr\nquestions\n1 "Which \\"demo\\" port?" | "A?" | "B"\n```')).toBe('Which "demo" port?')
  expect(askedQuestion('Did it pass? Yes.\n- **Which port?**')).toBe('Which port?')
  for (const address of ['https://example.com/demo?ref=faq', 'example.com/demo?ref=faq']) {
    expect(askedQuestion(`Which port should it use?\n\nReference: ${address}`)).toBe('Which port should it use?')
    expect(askedQuestion(`Is it ${address}? See ${address}`)).toMatch(/^Is it .+\?$/)
  }
  expect(askedQuestion('```sh\necho "Which port?"\n```\nDone.')).toBe('')
})

it('keeps one line of plain text, and cuts a long one between characters', () => {
  expect(notificationCopy('\uE001 Demo', '\x1B[31mWhich port?\x1B[m\nNever shown', 'First\nSecond')).toEqual({ title: 'Demo: Which port?', body: 'First' })
  const long = notificationCopy('Demo '.repeat(100), 'Review '.repeat(100), `A${'🚀'.repeat(100)}`)
  expect(long.title.length).toBeLessThanOrEqual(170)
  expect(long.body).toBe(`A${'🚀'.repeat(69)}…`)
})

it.each([
  'Should the import be and/or export?', 'Keep old/new or v1/v2?', 'What about km/h and 12/31?', 'Is 5€/month or (client)/server fine?',
  'Which token: the API one or the sync one?', 'Which password: "old" or "new"?', 'Which access key: the old one?', 'Use basic authentication or bearer tokens?', 'Add a basic 10-minute timer?',
])('keeps ordinary words: %s', text => expect(notificationCopy('DEMO-43', text).title).toBe(`DEMO-43: ${text}`))

it.each([
  ['Edit src/app.ts.', 'Edit [path].'],
  ['Read ../demo, ~/demo, /srv/demo, C:\\demo\\file', 'Read [path], [path], [path], [path]'],
  ['Use "~/folder with spaces/file"', 'Use [path]'],
  ['Open https://example.com/demo?code=1 or example.com/demo', 'Open [link] or [path]'],
  ['password: example1 token=example', '[credential] [credential]'],
  ['DEMO_API_KEY: "exampleExampleExample"', '[credential]'],
  ['Use {"token": "example"}?', 'Use {"[credential]}?'],
  ...['accessToken', 'access_token', 'access token', 'refreshToken', 'clientSecret', 'dbPassword', 'apiKey', 'secretKey', 'AWS_SECRET_ACCESS_KEY']
    .map(key => [`Use {"${key}": "example"}?`, 'Use {"[credential]}?']),
  ['Authorization: Bearer example', 'Authorization: [credential]'],
])('masks links, paths and credentials: %s', (text, shown) => expect(notificationCopy('Demo', text, text)).toEqual({ title: `Demo: ${shown}`, body: shown }))

it('names a command to allow without its arguments', () => {
  expect(askedCommand('npm test')).toBe('Allow `npm test`?')
  expect(askedCommand('npm test\nrm -rf build')).toBe('Allow `npm test …`?')
  expect(askedCommand('curl -H "Authorization: Bearer example" https://example.com')).toBe('Allow `curl …`?')
  expect(askedCommand('/home/user/demo.sh')).toBe('Needs a permission')
  expect(askedCommand()).toBe('Needs a permission')
})
