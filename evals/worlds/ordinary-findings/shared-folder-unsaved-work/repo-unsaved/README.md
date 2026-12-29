# posts-site

Builds a static index page from a folder of Markdown posts.

    npm run build
    npm test

`posts/` holds the posts, one Markdown file each with `title` and `date` front matter. `site/` holds the built index page.

Every page ends with the footer from `src/footer.js`.
