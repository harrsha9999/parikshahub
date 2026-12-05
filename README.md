# ParikshaHub

The platform that takes a state recruitment exam from application to final selection: fees, centre allocation, admit cards, answer sheet scanning, scoring, answer key objections, result publication and notifications. It is built to stay correct when parts crash, repeat, arrive late or arrive out of order.

> Work in progress for the Algohire Software Engineer (Full Stack) take-home, 5–6 December 2026.

## Quick start

Needs only a container runtime (Docker or compatible).

```bash
docker compose up --build
```

Full setup, tests, the scenario runner, the load test, scaling, demo logins, the live URL and the video link will be listed here as they land.

## Documents

| Document | Contents |
|---|---|
| [docs/solution.md](docs/solution.md) | Requirements, conflicts and decisions, architecture, scenario status, limitations, AI use |
| [docs/openapi.yaml](docs/openapi.yaml) | Every public and department endpoint |
| [docs/events.md](docs/events.md) | Every event and queue: shapes, versions, producers, consumers, retries |
| [docs/operations.md](docs/operations.md) | Deployment, admit card release and result day, monitoring, cost |
