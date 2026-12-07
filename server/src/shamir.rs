//! Shamir's secret sharing over GF(2^8), used to split the unseal key.
//!
//! Each byte of the secret is the constant term of a random polynomial of
//! degree `threshold - 1`. A share is that polynomial evaluated at a non-zero
//! x, for every byte, followed by x itself. Any `threshold` shares recover the
//! secret by Lagrange interpolation at x = 0; fewer reveal nothing.
//!
//! Field arithmetic is branch-free on secret data (no lookup tables indexed by
//! secret bytes), so share handling does not leak through cache timing.

use zeroize::Zeroize;

/// Multiply in GF(2^8) with the AES reduction polynomial x^8+x^4+x^3+x+1.
fn mul(mut a: u8, mut b: u8) -> u8 {
    let mut p = 0u8;
    for _ in 0..8 {
        p ^= a & 0u8.wrapping_sub(b & 1);
        let carry = 0u8.wrapping_sub(a >> 7);
        a = (a << 1) ^ (0x1b & carry);
        b >>= 1;
    }
    p
}

/// Multiplicative inverse: a^254. The exponent is public, so the loop shape
/// does not depend on the secret.
fn inv(a: u8) -> u8 {
    let mut result = 1u8;
    let mut base = a;
    let mut e = 254u8;
    while e > 0 {
        if e & 1 == 1 {
            result = mul(result, base);
        }
        base = mul(base, base);
        e >>= 1;
    }
    result
}

/// Evaluate the polynomial (lowest coefficient first) at x, by Horner's rule.
fn eval(coeffs: &[u8], x: u8) -> u8 {
    coeffs.iter().rev().fold(0u8, |acc, &c| mul(acc, x) ^ c)
}

/// Split `secret` into `shares` parts, any `threshold` of which recover it.
pub fn split(secret: &[u8], shares: u8, threshold: u8) -> Result<Vec<Vec<u8>>, &'static str> {
    if secret.is_empty() {
        return Err("secret is empty");
    }
    if threshold == 0 || shares < threshold {
        return Err("threshold must be between 1 and the number of shares");
    }
    let mut out: Vec<Vec<u8>> = (0..shares)
        .map(|_| Vec::with_capacity(secret.len() + 1))
        .collect();
    let mut coeffs = vec![0u8; threshold as usize];
    for &byte in secret {
        coeffs[0] = byte;
        getrandom::fill(&mut coeffs[1..]).map_err(|_| "operating system RNG unavailable")?;
        for (i, share) in out.iter_mut().enumerate() {
            share.push(eval(&coeffs, i as u8 + 1));
        }
    }
    coeffs.zeroize();
    for (i, share) in out.iter_mut().enumerate() {
        share.push(i as u8 + 1);
    }
    Ok(out)
}

/// Recover the secret from `threshold` or more shares. With too few shares, or
/// with a wrong share, the result is garbage: the caller must authenticate it
/// (the barrier does, by decrypting the root key with it).
pub fn combine(shares: &[Vec<u8>]) -> Result<Vec<u8>, &'static str> {
    let first = shares.first().ok_or("no shares")?;
    if first.len() < 2 {
        return Err("share is too short");
    }
    let len = first.len() - 1;
    let mut xs = Vec::with_capacity(shares.len());
    for s in shares {
        if s.len() != len + 1 {
            return Err("shares have different lengths");
        }
        let x = s[len];
        if x == 0 || xs.contains(&x) {
            return Err("duplicate or invalid share");
        }
        xs.push(x);
    }
    let mut secret = vec![0u8; len];
    for (pos, out) in secret.iter_mut().enumerate() {
        let mut acc = 0u8;
        for i in 0..shares.len() {
            let mut num = 1u8;
            let mut den = 1u8;
            for j in 0..shares.len() {
                if i != j {
                    num = mul(num, xs[j]);
                    den = mul(den, xs[i] ^ xs[j]);
                }
            }
            acc ^= mul(shares[i][pos], mul(num, inv(den)));
        }
        *out = acc;
    }
    Ok(secret)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn field_inverse_holds_for_every_element() {
        for a in 1..=255u8 {
            assert_eq!(mul(a, inv(a)), 1, "a = {a}");
        }
    }

    #[test]
    fn any_threshold_subset_recovers_the_secret() {
        let secret: Vec<u8> = (0..32).map(|i| (i * 7 + 3) as u8).collect();
        let shares = split(&secret, 5, 3).unwrap();
        assert_eq!(shares.len(), 5);
        for a in 0..5 {
            for b in (a + 1)..5 {
                for c in (b + 1)..5 {
                    let subset = vec![shares[a].clone(), shares[b].clone(), shares[c].clone()];
                    assert_eq!(combine(&subset).unwrap(), secret);
                }
            }
        }
        // All five work too, in any order.
        let mut all = shares.clone();
        all.reverse();
        assert_eq!(combine(&all).unwrap(), secret);
    }

    #[test]
    fn too_few_shares_do_not_recover_the_secret() {
        let secret = [0xA5u8; 32];
        let shares = split(&secret, 5, 3).unwrap();
        let two = vec![shares[0].clone(), shares[4].clone()];
        assert_ne!(combine(&two).unwrap(), secret);
    }

    #[test]
    fn single_share_mode_round_trips() {
        let secret = [9u8; 32];
        let shares = split(&secret, 1, 1).unwrap();
        assert_eq!(combine(&shares).unwrap(), secret);
    }

    #[test]
    fn rejects_bad_input() {
        assert!(split(&[1, 2, 3], 2, 3).is_err());
        assert!(split(&[], 3, 2).is_err());
        let shares = split(&[1, 2, 3], 3, 2).unwrap();
        assert!(combine(&[shares[0].clone(), shares[0].clone()]).is_err());
        assert!(combine(&[]).is_err());
    }
}
