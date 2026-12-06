"""Write the generated request-body schemas (scripts/openapi-schemas.mjs output) into docs/openapi.yaml, keeping its
layout: each listed operation's requestBody points at components/schemas/<Name>, and the schemas are (re)written
between the GENERATED markers under components.schemas. Usage: python3 scripts/openapi-apply.py schemas.json"""
import json, re, sys

data = json.load(open(sys.argv[1]))
spec_path = "docs/openapi.yaml"
text = open(spec_path).read()

START, END = "    # GENERATED request schemas (scripts/openapi-schemas.mjs): do not edit by hand\n", "    # END GENERATED\n"
text = re.sub(re.escape(START) + r".*?" + re.escape(END), "", text, flags=re.S)
block = "".join(f"    {name}: {json.dumps(schema)}\n" for name, schema in sorted(data["schemas"].items()))
text = text.replace("  schemas:\n", "  schemas:\n" + START + block + END, 1)

lines = text.split("\n")
missing = []
for route, name in data["routes"].items():
    method, path = route.split(" ", 1)
    try:
        p = lines.index(f"  {path}:")
    except ValueError:
        missing.append(route); continue
    done = False
    for i in range(p + 1, len(lines)):
        if re.match(r"^  \S", lines[i]):
            break
        if lines[i] == f"    {method.lower()}:":
            for j in range(i + 1, len(lines)):
                if re.match(r"^    \S", lines[j]) or re.match(r"^  \S", lines[j]):
                    break
                if lines[j].lstrip().startswith("requestBody:"):
                    indent = lines[j][: len(lines[j]) - len(lines[j].lstrip())]
                    lines[j] = f'{indent}requestBody: {{ required: true, content: {{ application/json: {{ schema: {{ $ref: "#/components/schemas/{name}" }} }} }} }}'
                    done = True
                    break
            break
    if not done:
        missing.append(route)
open(spec_path, "w").write("\n".join(lines))
print(f"{len(data['schemas'])} schemas; {len(data['routes']) - len(missing)} request bodies linked; not found: {missing}")
