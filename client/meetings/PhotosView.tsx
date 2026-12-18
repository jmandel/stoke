// Photos Tab (/meetings/:eventId/photos):
// Streams local /fhir/Binary/... event photos (woodear-only Media) in a clean
// gallery with captions, sharer attribution, and a lightbox with lazy photo comments.

import React, { useEffect, useRef, useState } from "react";
import { Camera, Heart, Lock, MessageSquare, X } from "lucide-react";
import { Link } from "../workspace";
import { useStaticData } from "../useData";
import { ReadFailure } from "../ReadFailure";
import type { MeetingEvent, MeetingPhoto } from "../../src/meetings/model";
import { fetchMeetingPhotos, fetchPhotoComments } from "./api";
import { formatTimestamp, isLocalBinaryUrl, personUrl } from "./helpers";
import { MeetingBinaryImage, ThreadList } from "./components";

export function PhotosView({ meeting }: { meeting: MeetingEvent }) {
  const { data, error, retry } = useStaticData(
    `meeting-photos:${meeting.id}`,
    (signal) => fetchMeetingPhotos(meeting.id, signal),
  );
  const [selected, setSelected] = useState<MeetingPhoto | null>(null);
  const [limit, setLimit] = useState(60);

  if (error) {
    return <ReadFailure retry={retry}>Couldn’t load photos ({error}).</ReadFailure>;
  }

  if (!data) {
    return (
      <div className="mtg-loading-inline" role="status">
        <span className="spinner" /> Loading photos…
      </div>
    );
  }

  if (data.status === "restricted") {
    return (
      <div className="empty mtg-empty-box">
        <Lock size={22} className="muted" aria-hidden="true" />
        <h3>Event photos are restricted</h3>
        <p className="muted">Sign in with an authorized account to browse event photos.</p>
      </div>
    );
  }

  const photos = (data.status === "ok" ? data.data : []).filter((p) => isLocalBinaryUrl(p.url));

  if (!photos.length) {
    return (
      <div className="empty mtg-empty-box">
        <Camera size={22} className="muted" aria-hidden="true" />
        <h3>No event photos</h3>
        <p className="muted">No event photos are stored in this workspace snapshot.</p>
      </div>
    );
  }

  const shown = photos.slice(0, limit);

  return (
    <div className="mtg-photos">
      <div className="mtg-photo-grid">
        {shown.map((photo) => (
          <button
            key={photo.id}
            type="button"
            className="mtg-photo-tile"
            onClick={() => setSelected(photo)}
          >
            <div className="mtg-photo-frame">
              <MeetingBinaryImage
                url={photo.url}
                alt={photo.caption || "Event photo"}
                className="mtg-photo-img"
                fallback={
                  <div className="mtg-photo-placeholder">
                    <Camera size={20} />
                  </div>
                }
              />
            </div>
            {(photo.caption || photo.sharerName || photo.likes || photo.comments) && (
              <div className="mtg-photo-cap">
                {photo.caption && <span className="mtg-photo-text">{photo.caption}</span>}
                <div className="mtg-photo-meta">
                  <span>{photo.sharerName || ""}</span>
                  <span className="mtg-photo-stats">
                    {typeof photo.likes === "number" && photo.likes > 0 && (
                      <span>
                        <Heart size={12} /> {photo.likes}
                      </span>
                    )}
                    {typeof photo.comments === "number" && photo.comments > 0 && (
                      <span>
                        <MessageSquare size={12} /> {photo.comments}
                      </span>
                    )}
                  </span>
                </div>
              </div>
            )}
          </button>
        ))}
      </div>

      {photos.length > limit && (
        <div className="mtg-load-more">
          <button type="button" className="button" onClick={() => setLimit((n) => n + 60)}>
            Load more photos ({photos.length - limit} remaining)
          </button>
        </div>
      )}

      {selected && (
        <PhotoLightbox
          photo={selected}
          timezone={meeting.timezone}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
}

function PhotoLightbox({
  photo,
  timezone,
  onClose,
}: {
  photo: MeetingPhoto;
  timezone?: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const commentsRes = useStaticData(
    `meeting-photo-comments:${photo.id}`,
    (signal) => fetchPhotoComments(photo.id, signal),
  );

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    dlg.showModal();
    return () => {
      if (dlg.open) dlg.close();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className="mtg-lightbox"
      aria-label={photo.caption || "Event photo"}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <div className="mtg-lightbox-inner">
        <header className="mtg-lightbox-head">
          <div>
            {photo.sharerName && (
              photo.sharerPractitionerId ? (
                <Link to={personUrl(photo.sharerPractitionerId)} onClick={onClose}>
                  <strong>{photo.sharerName}</strong>
                </Link>
              ) : (
                <strong>{photo.sharerName}</strong>
              )
            )}
            {photo.created && <small className="muted"> · {formatTimestamp(photo.created, timezone)}</small>}
          </div>
          <button type="button" className="icon-button" aria-label="Close photo" onClick={onClose}>
            <X size={18} />
          </button>
        </header>

        <div className="mtg-lightbox-stage">
          <MeetingBinaryImage
            url={photo.url}
            alt={photo.caption || "Event photo"}
            className="mtg-lightbox-img"
          />
        </div>

        {photo.caption && <p className="mtg-lightbox-caption">{photo.caption}</p>}

        <section className="mtg-lightbox-comments">
          <h3>Comments</h3>
          {commentsRes.error ? (
            <ReadFailure retry={commentsRes.retry}>Couldn’t load comments.</ReadFailure>
          ) : !commentsRes.data ? (
            <p className="muted">Loading comments…</p>
          ) : commentsRes.data.status !== "ok" ? (
            <p className="muted">No comments available.</p>
          ) : (
            <ThreadList
              messages={commentsRes.data.data}
              timezone={timezone}
              emptyLabel="No comments on this photo."
            />
          )}
        </section>
      </div>
    </dialog>
  );
}
