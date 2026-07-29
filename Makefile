.PHONY: install build test run simulate telemetry docker

install:
	npm ci

build:
	npm run build

test:
	npm test

run:
	npm start

simulate:
	npm run simulate

telemetry:
	npm run telemetry -- --format=otlp

docker:
	docker compose up --build
