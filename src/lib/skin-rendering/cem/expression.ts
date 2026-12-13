// Compiles OptiFine/EMF CEM animation expressions into closures over a flat value store.

export type Evaluate = () => number;

const PRECEDENCE: Record<string, number> = {
  '||': 1,
  '&&': 2,
  '==': 3,
  '!=': 3,
  '<': 4,
  '<=': 4,
  '>': 4,
  '>=': 4,
  '+': 5,
  '-': 5,
  '*': 6,
  '/': 6,
  '%': 6,
};

const TOKEN = /\s*(nbt\([^)]*\)|\d+\.?\d*|\.\d+|[A-Za-z_][\w.]*|\|\||&&|==|!=|<=|>=|[-+*/%<>!(),])/y;

function seededRandom(seed: number): number {
  const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

function wrapRadians(value: number): number {
  const turn = Math.PI * 2;
  return ((((value + Math.PI) % turn) + turn) % turn) - Math.PI;
}

const FUNCTIONS: Record<string, (...args: number[]) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  abs: Math.abs,
  sqrt: Math.sqrt,
  exp: Math.exp,
  pow: Math.pow,
  min: Math.min,
  max: Math.max,
  round: Math.round,
  torad: (deg) => (deg * Math.PI) / 180,
  todeg: (rad) => (rad * 180) / Math.PI,
  wraprad: wrapRadians,
  clamp: (x, low, high) => Math.min(Math.max(x, low), high),
  between: (x, low, high) => (x >= low && x <= high ? 1 : 0),
  in: (x, ...options) => (options.includes(x) ? 1 : 0),
  random: (seed) => seededRandom(seed),
};

export class CemScope {
  readonly values: number[] = [];
  readonly strings = new Map<string, string>();
  private readonly slots = new Map<string, number>();

  slot(name: string): number {
    let index = this.slots.get(name);
    if (index === undefined) {
      index = this.values.length;
      this.slots.set(name, index);
      this.values.push(0);
    }
    return index;
  }

  set(name: string, value: number | boolean): void {
    this.values[this.slot(name)] = Number(value);
  }

  get(name: string): number {
    return this.values[this.slot(name)];
  }

  compile(source: string): Evaluate {
    const tokens: string[] = [];
    TOKEN.lastIndex = 0;
    let end = 0;
    for (let match = TOKEN.exec(source); match; match = TOKEN.exec(source)) {
      tokens.push(match[1]);
      end = TOKEN.lastIndex;
    }
    if (source.slice(end).trim()) throw new Error(`Unsupported CEM expression: ${source}`);

    let position = 0;
    const next = () => tokens[position++];

    const binary = (minimum: number): Evaluate => {
      let left = unary();
      while (PRECEDENCE[tokens[position]] >= minimum) {
        const operator = next();
        left = combine(operator, left, binary(PRECEDENCE[operator] + 1));
      }
      return left;
    };

    const unary = (): Evaluate => {
      const token = next();
      if (token === '-') {
        const operand = unary();
        return () => -operand();
      }
      if (token === '!') {
        const operand = unary();
        return () => (operand() ? 0 : 1);
      }
      if (token === '(') {
        const inner = binary(1);
        next();
        return inner;
      }
      if (token.startsWith('nbt(')) return this.compileNbt(token);
      if (/^[\d.]/.test(token)) {
        const value = Number(token);
        return () => value;
      }
      if (tokens[position] === '(') return call(token);
      if (token === 'pi') return () => Math.PI;
      if (token === 'true') return () => 1;
      if (token === 'false') return () => 0;

      const index = this.slot(token);
      return () => this.values[index];
    };

    const call = (name: string): Evaluate => {
      next();
      const args: Evaluate[] = [];
      while (tokens[position] !== ')') {
        args.push(binary(1));
        if (tokens[position] === ',') next();
      }
      next();

      if (name === 'if') {
        return () => {
          for (let i = 0; i + 1 < args.length; i += 2) {
            if (args[i]()) return args[i + 1]();
          }
          return args[args.length - 1]();
        };
      }

      const fn = FUNCTIONS[name];
      if (!fn) throw new Error(`Unsupported CEM function: ${name}`);
      const [a, b, c] = args;
      if (args.length === 1) return () => fn(a());
      if (args.length === 2) return () => fn(a(), b());
      if (args.length === 3) return () => fn(a(), b(), c());
      return () => fn(...args.map((arg) => arg()));
    };

    return binary(1);
  }

  private compileNbt(token: string): Evaluate {
    const body = token.slice(4, -1);
    const comma = body.indexOf(',');
    const path = body.slice(0, comma).trim();
    const pattern = new RegExp(`^${body.slice(comma + 1).trim().replace(/^raw:iregex:/, '')}$`, 'i');
    return () => (pattern.test(this.strings.get(path) ?? '') ? 1 : 0);
  }
}

function combine(operator: string, a: Evaluate, b: Evaluate): Evaluate {
  switch (operator) {
    case '||':
      return () => (a() || b() ? 1 : 0);
    case '&&':
      return () => (a() && b() ? 1 : 0);
    case '==':
      return () => (a() === b() ? 1 : 0);
    case '!=':
      return () => (a() !== b() ? 1 : 0);
    case '<':
      return () => (a() < b() ? 1 : 0);
    case '<=':
      return () => (a() <= b() ? 1 : 0);
    case '>':
      return () => (a() > b() ? 1 : 0);
    case '>=':
      return () => (a() >= b() ? 1 : 0);
    case '+':
      return () => a() + b();
    case '-':
      return () => a() - b();
    case '*':
      return () => a() * b();
    case '/':
      return () => a() / b();
    default:
      return () => a() % b();
  }
}
