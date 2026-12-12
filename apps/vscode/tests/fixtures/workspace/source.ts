import { calculateTotal } from "./totals";

export function firstMethod() {
  return calculateTotal(20);
}

export function secondMethod() {
  return firstMethod();
}

export function leaf() {
  return 0;
}
