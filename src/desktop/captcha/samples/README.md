# Captcha sample images

Five images of Amazon's type-the-characters captcha, used by `samples.spec.ts` to prove that the
letters are read correctly. They are copied unchanged from `tests/captchas` of the
[amazoncaptcha](https://github.com/a-maliarov/amazoncaptcha) project, at commit
`a6ebc69a690b8b625648764c42c83f750ae0d975`.

They are covered by that project's MIT licence, kept in
[`src/desktop/assets/captcha-letters.LICENSE.txt`](../../assets/captcha-letters.LICENSE.txt).

| File               | Letters                           |
| ------------------ | --------------------------------- |
| `notcorrupted.jpg` | KRJNBY                            |
| `corrupted.png`    | UGXGMM                            |
| `corrupted_1.png`  | BPXHGH                            |
| `corrupted_2.png`  | KMGMXE                            |
| `notsolved.jpg`    | Must be refused, never guessed at |
