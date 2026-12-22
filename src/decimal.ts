/**
 * Exact base-10 decimal and rational arithmetic using BigInt (R24).
 * Never uses binary floating point for financial calculations.
 * Rounding is always half away from zero and performed only for display.
 */

const POW10_CACHE: bigint[] = [1n];

function pow10(n: number): bigint {
  if (n < 0) throw new RangeError(`pow10 exponent must be >= 0, got ${n}`);
  while (POW10_CACHE.length <= n) {
    POW10_CACHE.push(POW10_CACHE[POW10_CACHE.length - 1]! * 10n);
  }
  return POW10_CACHE[n]!;
}

function absBigInt(n: bigint): bigint {
  return n < 0n ? -n : n;
}

export class Decimal {
  readonly coeff: bigint;
  readonly scale: number;

  static readonly ZERO = new Decimal(0n, 0);
  static readonly ONE = new Decimal(1n, 0);
  static readonly HUNDRED = new Decimal(100n, 0);

  constructor(coeff: bigint, scale: number) {
    if (scale < 0 || !Number.isInteger(scale)) {
      throw new RangeError(`Decimal scale must be a non-negative integer, got ${scale}`);
    }
    if (coeff === 0n) {
      this.coeff = 0n;
      this.scale = 0;
      return;
    }
    let c = coeff;
    let s = scale;
    while (s > 0 && c % 10n === 0n) {
      c /= 10n;
      s -= 1;
    }
    this.coeff = c;
    this.scale = s;
  }

  static tryParse(input: string | number | bigint | Decimal): Decimal | null {
    if (input instanceof Decimal) return input;
    if (typeof input === 'bigint') return new Decimal(input, 0);
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) return null;
      return Decimal.tryParse(String(input));
    }
    const raw = input.trim();
    if (!raw) return null;

    // Support standard decimal and scientific notation (e.g., from API numbers like 1e-7)
    const match = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(raw);
    if (!match) return null;

    const sign = match[1] === '-' ? -1n : 1n;
    const intPart = match[2] ?? '';
    const fracPart = match[3] ?? match[4] ?? '';
    const exp = match[5] ? Number.parseInt(match[5], 10) : 0;
    if (!Number.isSafeInteger(exp)) return null;

    const digits = (intPart + fracPart).replace(/^0+(?=\d)/, '');
    if (!digits) return Decimal.ZERO;
    const baseCoeff = BigInt(digits) * sign;
    const rawScale = fracPart.length - exp;

    if (rawScale >= 0) {
      return new Decimal(baseCoeff, rawScale);
    }
    return new Decimal(baseCoeff * pow10(-rawScale), 0);
  }

  static from(input: string | number | bigint | Decimal): Decimal {
    const parsed = Decimal.tryParse(input);
    if (!parsed) {
      throw new Error(`Invalid decimal value: ${String(input)}`);
    }
    return parsed;
  }

  isZero(): boolean {
    return this.coeff === 0n;
  }

  isPositive(): boolean {
    return this.coeff > 0n;
  }

  isNegative(): boolean {
    return this.coeff < 0n;
  }

  neg(): Decimal {
    return this.coeff === 0n ? Decimal.ZERO : new Decimal(-this.coeff, this.scale);
  }

  abs(): Decimal {
    return this.coeff < 0n ? new Decimal(-this.coeff, this.scale) : this;
  }

  add(other: Decimal): Decimal {
    if (this.coeff === 0n) return other;
    if (other.coeff === 0n) return this;
    if (this.scale === other.scale) {
      return new Decimal(this.coeff + other.coeff, this.scale);
    }
    if (this.scale > other.scale) {
      return new Decimal(this.coeff + other.coeff * pow10(this.scale - other.scale), this.scale);
    }
    return new Decimal(this.coeff * pow10(other.scale - this.scale) + other.coeff, other.scale);
  }

  sub(other: Decimal): Decimal {
    return this.add(other.neg());
  }

  mul(other: Decimal): Decimal {
    if (this.coeff === 0n || other.coeff === 0n) return Decimal.ZERO;
    return new Decimal(this.coeff * other.coeff, this.scale + other.scale);
  }

  cmp(other: Decimal): -1 | 0 | 1 {
    if (this.coeff === 0n && other.coeff === 0n) return 0;
    let lhs = this.coeff;
    let rhs = other.coeff;
    if (this.scale > other.scale) {
      rhs *= pow10(this.scale - other.scale);
    } else if (other.scale > this.scale) {
      lhs *= pow10(other.scale - this.scale);
    }
    if (lhs < rhs) return -1;
    if (lhs > rhs) return 1;
    return 0;
  }

  eq(other: Decimal): boolean {
    return this.cmp(other) === 0;
  }

  /**
   * Rounds this exact decimal half away from zero to `dp` decimal places.
   */
  round(dp: number): Decimal {
    if (dp < 0 || !Number.isInteger(dp)) {
      throw new RangeError(`dp must be a non-negative integer, got ${dp}`);
    }
    if (this.scale <= dp) return this;
    const drop = this.scale - dp;
    const divisor = pow10(drop);
    const neg = this.coeff < 0n;
    const absC = absBigInt(this.coeff);
    let q = absC / divisor;
    const r = absC % divisor;
    if (r * 2n >= divisor) {
      q += 1n;
    }
    if (q === 0n) return Decimal.ZERO;
    return new Decimal(neg ? -q : q, dp);
  }

  /**
   * Formats with exact `dp` decimal places, rounded half away from zero, without thousands separators.
   */
  toFixed(dp: number): string {
    const rounded = this.round(dp);
    const neg = rounded.coeff < 0n;
    let absC = absBigInt(rounded.coeff);
    if (rounded.scale < dp) {
      absC *= pow10(dp - rounded.scale);
    }
    const digits = absC.toString();
    const prefix = neg && absC > 0n ? '-' : '';
    if (dp === 0) {
      return prefix + digits;
    }
    const padded = digits.padStart(dp + 1, '0');
    const split = padded.length - dp;
    return `${prefix}${padded.slice(0, split)}.${padded.slice(split)}`;
  }

  /**
   * Canonical exact string representation with no trailing fractional zeros and no scientific notation.
   */
  toString(): string {
    if (this.coeff === 0n) return '0';
    const neg = this.coeff < 0n;
    const digits = absBigInt(this.coeff).toString();
    const prefix = neg ? '-' : '';
    if (this.scale === 0) return prefix + digits;
    const padded = digits.padStart(this.scale + 1, '0');
    const split = padded.length - this.scale;
    return `${prefix}${padded.slice(0, split)}.${padded.slice(split)}`;
  }

  /**
   * Only for non-financial uses such as SVG layout coordinates.
   */
  toNumber(): number {
    return Number(this.toString());
  }
}

/**
 * Exact rational number `num / den` (with `den > 0`), represented from exact Decimals.
 * Enables single-step half-away-from-zero display rounding and exact sorting comparisons
 * with zero intermediate rounding error (R24).
 */
export class Rational {
  readonly num: bigint;
  readonly den: bigint; // always > 0

  constructor(num: bigint, den: bigint) {
    if (den === 0n) throw new RangeError('Division by zero in Rational');
    if (den < 0n) {
      this.num = -num;
      this.den = -den;
    } else {
      this.num = num;
      this.den = den;
    }
  }

  static fromDecimals(numerator: Decimal, denominator: Decimal): Rational {
    if (denominator.isZero()) {
      throw new RangeError('Division by zero in Rational.fromDecimals');
    }
    let n = numerator.coeff;
    let d = denominator.coeff;
    if (numerator.scale > denominator.scale) {
      d *= pow10(numerator.scale - denominator.scale);
    } else if (denominator.scale > numerator.scale) {
      n *= pow10(denominator.scale - numerator.scale);
    }
    return new Rational(n, d);
  }

  static fromDecimal(d: Decimal): Rational {
    return new Rational(d.coeff, pow10(d.scale));
  }

  mulInt(k: bigint): Rational {
    return new Rational(this.num * k, this.den);
  }

  abs(): Rational {
    return this.num < 0n ? new Rational(-this.num, this.den) : this;
  }

  cmp(other: Rational): -1 | 0 | 1 {
    const lhs = this.num * other.den;
    const rhs = other.num * this.den;
    if (lhs < rhs) return -1;
    if (lhs > rhs) return 1;
    return 0;
  }

  cmpDecimal(d: Decimal): -1 | 0 | 1 {
    return this.cmp(Rational.fromDecimal(d));
  }

  /**
   * Rounds this exact rational to `dp` decimal places, half away from zero, in a single exact step.
   */
  roundToDecimal(dp: number): Decimal {
    if (dp < 0 || !Number.isInteger(dp)) {
      throw new RangeError(`dp must be a non-negative integer, got ${dp}`);
    }
    const neg = this.num < 0n;
    const scaled = absBigInt(this.num) * pow10(dp);
    let q = scaled / this.den;
    const r = scaled % this.den;
    if (r * 2n >= this.den) {
      q += 1n;
    }
    if (q === 0n) return Decimal.ZERO;
    return new Decimal(neg ? -q : q, dp);
  }

  toFixed(dp: number): string {
    return this.roundToDecimal(dp).toFixed(dp);
  }
}
