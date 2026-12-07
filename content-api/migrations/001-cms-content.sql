-- Content API store on SQL Server (only when CONTENT_STORE=sql; the default file store needs no database).
-- A separate table from dbo.ContentRecords, so the existing admin panel's records are untouched.
IF OBJECT_ID('dbo.CmsContent', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.CmsContent (
    ContentType NVARCHAR(20) NOT NULL,
    ContentId NVARCHAR(80) NOT NULL,
    Status NVARCHAR(20) NOT NULL,
    DataJson NVARCHAR(MAX) NOT NULL,
    CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_CmsContent_CreatedAt DEFAULT SYSUTCDATETIME(),
    UpdatedAt DATETIME2 NOT NULL CONSTRAINT DF_CmsContent_UpdatedAt DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_CmsContent PRIMARY KEY (ContentType, ContentId),
    CONSTRAINT CK_CmsContent_Type CHECK (ContentType IN ('article', 'product', 'download')),
    CONSTRAINT CK_CmsContent_Status CHECK (Status IN ('draft', 'in_review', 'published', 'archived'))
  );
  CREATE INDEX IX_CmsContent_Status ON dbo.CmsContent (ContentType, Status, UpdatedAt DESC);
END
