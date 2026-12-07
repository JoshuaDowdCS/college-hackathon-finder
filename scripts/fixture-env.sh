# Source this file for a dedicated fixture database. Never point it at a live database.
FINDER_TEST_PORT="${FINDER_TEST_PORT:-55442}"
export FINDER_TEST_OWNER_URL="postgres://postgres:fixture-only@127.0.0.1:${FINDER_TEST_PORT}/finder_test"
export FINDER_TEST_PUBLISH_URL="postgres://finder_publisher:fixture-only@127.0.0.1:${FINDER_TEST_PORT}/finder_test"
export FINDER_TEST_READ_URL="postgres://finder_reader:fixture-only@127.0.0.1:${FINDER_TEST_PORT}/finder_test"
export FINDER_TEST_INTAKE_URL="postgres://finder_intake:fixture-only@127.0.0.1:${FINDER_TEST_PORT}/finder_test"
export FINDER_TEST_MODERATOR_URL="postgres://finder_moderator:fixture-only@127.0.0.1:${FINDER_TEST_PORT}/finder_test"
export FINDER_TEST_RESEARCH_URL="postgres://postgres:fixture-only@127.0.0.1:${FINDER_TEST_PORT}/finder_research_test"
