import psycopg2
from psycopg2.extras import RealDictCursor
from dotenv import load_dotenv

from env_utils import env_int, env_str

load_dotenv()


def db_settings() -> dict:
    """
    Connection settings from the environment.

    Read through env_utils so that a blank line in .env (`DB_PORT=`) falls back
    to the default instead of returning "" — which for the port would crash in
    int(), and for the database name would silently try to connect to
    something other than what was intended. See env_utils for the bug that
    prompted this.
    """
    return {
        "host": env_str("DB_HOST", "localhost"),
        "port": env_int("DB_PORT", 5432),
        "user": env_str("DB_USER", "postgres"),
        "password": env_str("DB_PASSWORD", ""),
        "dbname": env_str("DB_NAME", "meridian_db_fvp"),
    }


def get_db_connection():
    """
    A PostgreSQL connection with dictionary cursors.

    Connection failures are re-raised with the settings that were actually
    used, because the default psycopg2 message names neither the database nor
    the file to fix. "password authentication failed for user postgres" is the
    single most common setup problem on this project, and it has one cause:
    freelance-assistant-ai/.env and Backend/.env disagree about DB_PASSWORD.
    The password itself is never printed.
    """
    settings = db_settings()
    try:
        return psycopg2.connect(cursor_factory=RealDictCursor, **settings)
    except psycopg2.OperationalError as e:
        detail = str(e).strip().splitlines()[0] if str(e).strip() else "connection failed"
        raise psycopg2.OperationalError(
            f"{detail}\n"
            f"    Tried: host={settings['host']} port={settings['port']} "
            f"user={settings['user']} dbname={settings['dbname']} "
            f"password={'(set)' if settings['password'] else '(EMPTY)'}\n"
            f"    These come from freelance-assistant-ai/.env and must match "
            f"the DB_* values in Backend/.env exactly."
        ) from e
