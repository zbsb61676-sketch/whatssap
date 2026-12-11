import { useEffect, useState } from 'react';

const API_BASE = import.meta.env.VITE_API_URL || '';

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export default function MediaVaultPanel({ tenantId, setFeedback }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [title, setTitle] = useState('');
  const [keywords, setKeywords] = useState('');
  const [category, setCategory] = useState('pdf');
  const [caption, setCaption] = useState('');
  const [fileObj, setFileObj] = useState(null);

  const loadItems = async () => {
    if (!tenantId) return;
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/whatsapp/media-vault`, {
        credentials: 'include',
        headers: { 'x-tenant-id': tenantId },
      });
      const json = await res.json();
      if (res.ok && json.status) {
        setItems(json.data || []);
      }
    } catch {
      // ignore load failure
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadItems();
  }, [tenantId]);

  const handleUpload = async (e) => {
    e.preventDefault();
    if (!title.trim()) {
      setFeedback?.({ type: 'error', text: 'Please enter a title for the file.' });
      return;
    }
    if (!fileObj) {
      setFeedback?.({ type: 'error', text: 'Please choose a PDF, image, or document to upload.' });
      return;
    }
    if (fileObj.size > 4 * 1024 * 1024) {
      setFeedback?.({ type: 'error', text: 'File must be 4 MB or smaller.' });
      return;
    }

    setUploading(true);
    try {
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('Failed to read file'));
        reader.readAsDataURL(fileObj);
      });

      const res = await fetch(`${API_BASE}/api/whatsapp/media-vault`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId },
        body: JSON.stringify({
          title: title.trim(),
          keywords: keywords.trim(),
          category,
          caption: caption.trim(),
          fileName: fileObj.name,
          mimeType: fileObj.type || 'application/octet-stream',
          dataBase64,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.status) {
        throw new Error(json.error || 'Upload failed');
      }
      setTitle('');
      setKeywords('');
      setCaption('');
      setFileObj(null);
      setFeedback?.({ type: 'success', text: `Uploaded "${json.data.title}" to Media Vault.` });
      await loadItems();
    } catch (err) {
      setFeedback?.({ type: 'error', text: err.message || 'Failed to upload file' });
    } finally {
      setUploading(false);
    }
  };

  const handleDelete = async (item) => {
    try {
      const res = await fetch(
        `${API_BASE}/api/whatsapp/media-vault/${encodeURIComponent(item.id)}`,
        { method: 'DELETE', credentials: 'include', headers: { 'x-tenant-id': tenantId } }
      );
      const json = await res.json();
      if (!res.ok || !json.status) {
        throw new Error(json.error || 'Delete failed');
      }
      setItems((prev) => prev.filter((x) => x.id !== item.id));
      setFeedback?.({ type: 'success', text: `Removed "${item.title}" from Media Vault.` });
    } catch (err) {
      setFeedback?.({ type: 'error', text: err.message || 'Failed to delete item' });
    }
  };

  return (
    <div className="stack">
      <section className="card">
        <div className="card-header">
          <div>
            <h2>Media &amp; Document Vault</h2>
            <p className="muted">
              Upload reusable PDF brochures, price lists, product images, or audio once. AI replies and Flow Builder
              <strong> Send Vault Media </strong> nodes can send them automatically when customers ask.
            </p>
          </div>
          <span className="badge badge-info">{items.length} / 50 files</span>
        </div>

        <form className="stack" style={{ marginTop: 14 }} onSubmit={handleUpload}>
          <div className="two-col">
            <label>
              <span>Title *</span>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. 2026 Price List PDF"
              />
            </label>
            <label>
              <span>Auto-Send Keywords (comma-separated)</span>
              <input
                type="text"
                value={keywords}
                onChange={(e) => setKeywords(e.target.value)}
                placeholder="e.g. price list, brochure, catalog, pdf"
              />
            </label>
          </div>

          <div className="two-col">
            <label>
              <span>Category</span>
              <select value={category} onChange={(e) => setCategory(e.target.value)}>
                <option value="pdf">PDF / Brochure</option>
                <option value="image">Product Image</option>
                <option value="audio">Audio / Voice</option>
                <option value="document">Other Document</option>
              </select>
            </label>
            <label>
              <span>Default WhatsApp Caption (optional)</span>
              <input
                type="text"
                value={caption}
                onChange={(e) => setCaption(e.target.value)}
                placeholder="Here is our latest brochure!"
              />
            </label>
          </div>

          <div className="two-col" style={{ alignItems: 'end' }}>
            <label>
              <span>Choose File (max 4 MB) *</span>
              <input
                type="file"
                accept=".pdf,.png,.jpg,.jpeg,.webp,.gif,.mp3,.ogg,.wav,.txt,.csv,.docx,.xlsx"
                onChange={(e) => setFileObj(e.target.files?.[0] || null)}
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={uploading}>
              {uploading ? 'Uploading...' : 'Upload to Vault'}
            </button>
          </div>
        </form>
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h3>Saved Vault Files</h3>
            <p className="muted">
              AI can also trigger any file using <code>[[SEND_MEDIA:id]]</code> or by matching customer keywords.
            </p>
          </div>
        </div>

        {loading ? (
          <p className="muted" style={{ marginTop: 12 }}>Loading vault files...</p>
        ) : items.length === 0 ? (
          <p className="muted" style={{ marginTop: 12 }}>
            No files uploaded yet. Upload a brochure, catalog, or product image above.
          </p>
        ) : (
          <div className="stack" style={{ marginTop: 12 }}>
            {items.map((item) => (
              <div
                key={item.id}
                className="card"
                style={{ padding: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}
              >
                <div>
                  <strong>{item.title}</strong>{' '}
                  <span className="badge badge-neutral">{item.mimeType}</span>{' '}
                  <span className="badge badge-info">{formatBytes(item.sizeBytes)}</span>
                  <div className="muted" style={{ marginTop: 4 }}>
                    ID: <code>{item.id}</code> · File: {item.fileName}
                    {item.keywords?.length > 0 ? ` · Keywords: ${item.keywords.join(', ')}` : ''}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <a
                    className="btn btn-secondary btn-sm"
                    href={`${API_BASE}/api/whatsapp/media-vault/${encodeURIComponent(item.id)}/file?tenantId=${encodeURIComponent(tenantId)}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Preview
                  </a>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => handleDelete(item)}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
