// Native reads, batch entries and transactional links must agree on the
// exact spelling of a revision. PostgreSQL integer casts also accept aliases.
export const instanceAddress =
  /^([A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64})(?:\/_history\/([1-9][0-9]{0,8}))?$/;
