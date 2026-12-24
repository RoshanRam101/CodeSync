import { greet } from "./utils.ts";
import { Button } from "./components/Button.tsx";

export function main(): string {
  return greet("Roshan") + Button();
}

console.log(main());
