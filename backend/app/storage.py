from datetime import datetime, timedelta, timezone
from uuid import uuid4

from azure.core.exceptions import ResourceNotFoundError
from azure.storage.blob import (
    BlobSasPermissions,
    BlobServiceClient,
    ContentSettings,
    generate_blob_sas,
)

from app.config import settings


def _parse_connection_string(conn_str: str) -> dict[str, str]:
    parts: dict[str, str] = {}
    for segment in conn_str.split(";"):
        if "=" in segment:
            key, value = segment.split("=", 1)
            parts[key.strip().lower()] = value.strip()
    return parts


def _get_blob_service_client() -> BlobServiceClient:
    if not settings.AZURE_STORAGE_CONNECTION_STRING:
        raise RuntimeError("AZURE_STORAGE_CONNECTION_STRING environment variable is not set")
    return BlobServiceClient.from_connection_string(
        settings.AZURE_STORAGE_CONNECTION_STRING
    )


def upload_pdf(file_bytes: bytes) -> str:
    """Uploads PDF bytes to Azure Blob Storage and returns the unique blob name."""
    blob_name = f"{uuid4().hex}.pdf"
    service = _get_blob_service_client()
    blob_client = service.get_blob_client(
        container=settings.AZURE_BLOB_CONTAINER,
        blob=blob_name,
    )
    blob_client.upload_blob(
        file_bytes,
        overwrite=True,
        content_settings=ContentSettings(content_type="application/pdf"),
    )
    return blob_name


def delete_pdf(blob_name: str) -> None:
    """Deletes a blob if it exists."""
    service = _get_blob_service_client()
    blob_client = service.get_blob_client(
        container=settings.AZURE_BLOB_CONTAINER,
        blob=blob_name,
    )
    try:
        blob_client.delete_blob()
    except ResourceNotFoundError:
        pass


def generate_read_url(blob_name: str) -> str:
    """Generates a time-limited read-only SAS URL (works for Private and Public containers)."""
    parts = _parse_connection_string(settings.AZURE_STORAGE_CONNECTION_STRING)
    account_name = parts.get("accountname")
    account_key = parts.get("accountkey")
    endpoint_suffix = parts.get("endpointsuffix", "core.windows.net")

    if not account_name or not account_key:
        raise RuntimeError(
            "AZURE_STORAGE_CONNECTION_STRING must include AccountName and AccountKey"
        )

    sas_token = generate_blob_sas(
        account_name=account_name,
        container_name=settings.AZURE_BLOB_CONTAINER,
        blob_name=blob_name,
        account_key=account_key,
        permission=BlobSasPermissions(read=True),
        expiry=datetime.now(timezone.utc) + timedelta(hours=settings.SAS_EXPIRE_HOURS),
    )
    return (
        f"https://{account_name}.blob.{endpoint_suffix}/"
        f"{settings.AZURE_BLOB_CONTAINER}/{blob_name}?{sas_token}"
    )
