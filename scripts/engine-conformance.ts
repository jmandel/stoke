import { readFileSync, writeFileSync } from "node:fs";
import { bundle, guide, inventory } from "../src/engine/conformance/guide";
import { validateResource } from "../src/engine/wire";

const path = new URL("../src/engine/conformance/README.md", import.meta.url);
switch (process.argv[2]) {
  case "--write":
    writeFileSync(path, guide());
    break;
  case "--check":
    if (readFileSync(path, "utf8") !== guide())
      throw Error("Regenerate the guide with --write");
    validateResource(JSON.parse(JSON.stringify(bundle())));
    break;
  case "--bundle":
    console.log(JSON.stringify(bundle(), null, 2));
    break;
  case "--inventory":
    console.log(JSON.stringify(inventory(), null, 2));
    break;
  default:
    throw Error("Use --check, --write, --bundle or --inventory");
}
