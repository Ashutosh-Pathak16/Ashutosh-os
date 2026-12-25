#![no_std]

pub const MAX_ARGS: usize = 32;
pub const MAX_ARG_LEN: usize = 256;

#[derive(Clone, Copy)]
pub struct Arg {
    buf: [u8; MAX_ARG_LEN],
    len: usize,
}

impl Arg {
    const fn new() -> Self {
        Self {
            buf: [0; MAX_ARG_LEN],
            len: 0,
        }
    }

    pub fn as_str(&self) -> &str {
        core::str::from_utf8(&self.buf[..self.len]).unwrap_or("")
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.buf[..self.len]
    }
}

pub struct Argv {
    args: [Arg; MAX_ARGS],
    count: usize,
}

impl Argv {
    const fn new() -> Self {
        Self {
            args: [Arg::new(); MAX_ARGS],
            count: 0,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    pub fn len(&self) -> usize {
        self.count
    }

    pub fn get(&self, idx: usize) -> Option<&str> {
        if idx < self.count {
            Some(self.args[idx].as_str())
        } else {
            None
        }
    }

    pub fn iter(&self) -> ArgvIter<'_> {
        ArgvIter { argv: self, idx: 0 }
    }
}

impl core::ops::Index<usize> for Argv {
    type Output = str;

    fn index(&self, idx: usize) -> &str {
        self.get(idx).expect("argv index out of bounds")
    }
}

pub struct ArgvIter<'a> {
    argv: &'a Argv,
    idx: usize,
}

impl<'a> Iterator for ArgvIter<'a> {
    type Item = &'a str;

    fn next(&mut self) -> Option<Self::Item> {
        let item = self.argv.get(self.idx)?;
        self.idx += 1;
        Some(item)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Quote {
    None,
    Single,
    Double,
}

pub fn parse_argv(input: &str) -> Result<Argv, &'static str> {
    let mut argv = Argv::new();
    let mut cur = Arg::new();
    let mut in_arg = false;
    let mut quote = Quote::None;
    let mut escaped = false;

    for b in input.as_bytes() {
        let ch = *b;
        if escaped {
            if cur.len >= MAX_ARG_LEN {
                return Err("err: argument too long");
            }
            cur.buf[cur.len] = ch;
            cur.len += 1;
            in_arg = true;
            escaped = false;
            continue;
        }

        match quote {
            Quote::None => match ch {
                b'\\' => {
                    escaped = true;
                    in_arg = true;
                }
                b'\'' => {
                    quote = Quote::Single;
                    in_arg = true;
                }
                b'"' => {
                    quote = Quote::Double;
                    in_arg = true;
                }
                b' ' | b'\t' | b'\r' | b'\n' => {
                    if in_arg {
                        push_arg(&mut argv, cur)?;
                        cur = Arg::new();
                        in_arg = false;
                    }
                }
                _ => {
                    if cur.len >= MAX_ARG_LEN {
                        return Err("err: argument too long");
                    }
                    cur.buf[cur.len] = ch;
                    cur.len += 1;
                    in_arg = true;
                }
            },
            Quote::Single => {
                if ch == b'\'' {
                    quote = Quote::None;
                } else {
                    if cur.len >= MAX_ARG_LEN {
                        return Err("err: argument too long");
                    }
                    cur.buf[cur.len] = ch;
                    cur.len += 1;
                }
            }
            Quote::Double => match ch {
                b'"' => quote = Quote::None,
                b'\\' => escaped = true,
                _ => {
                    if cur.len >= MAX_ARG_LEN {
                        return Err("err: argument too long");
                    }
                    cur.buf[cur.len] = ch;
                    cur.len += 1;
                }
            },
        }
    }

    if escaped || quote != Quote::None {
        return Err("err: unterminated quote or escape");
    }

    if in_arg {
        push_arg(&mut argv, cur)?;
    }

    Ok(argv)
}

fn push_arg(argv: &mut Argv, arg: Arg) -> Result<(), &'static str> {
    if argv.count >= MAX_ARGS {
        return Err("err: too many arguments");
    }
    argv.args[argv.count] = arg;
    argv.count += 1;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_quoted_args() {
        let argv = parse_argv(r#"touch "my report v1.txt" 'a b'"#).unwrap();
        assert_eq!(argv.len(), 3);
        assert_eq!(&argv[0], "touch");
        assert_eq!(&argv[1], "my report v1.txt");
        assert_eq!(&argv[2], "a b");
    }

    #[test]
    fn rejects_unclosed_quote() {
        assert!(parse_argv(r#"echo "unterminated"#).is_err());
    }
}
