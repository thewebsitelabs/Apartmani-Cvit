/* Apartments — website embed widget.
   Usage on any website:
     <script src="https://YOUR-HOST/widget.js" data-apartment="your-slug"></script>
   It drops a responsive booking iframe where the script tag sits. That's the whole install.
   (The host UI also offers a plain <iframe> snippet if you prefer no script.) */
(function(){
  var s = document.currentScript;
  if(!s){ var all=document.getElementsByTagName('script'); s=all[all.length-1]; }
  var slug = s.getAttribute('data-apartment') || s.getAttribute('data-slug');
  if(!slug){ console.warn('[Apartments] add data-apartment="your-slug" to the widget script tag'); return; }
  var origin = new URL(s.src, location.href).origin;
  var height = s.getAttribute('data-height') || '760';
  var maxw   = s.getAttribute('data-maxwidth') || '480';

  var wrap = document.createElement('div');
  wrap.style.cssText = 'max-width:'+maxw+'px;margin:0 auto;width:100%';
  var f = document.createElement('iframe');
  f.src = origin + '/book/' + encodeURIComponent(slug) + '?embed=1';
  f.title = 'Book your stay';
  f.loading = 'lazy';
  f.style.cssText = 'width:100%;height:'+height+'px;border:0;border-radius:16px;box-shadow:0 8px 40px rgba(20,24,38,.08);background:#fff';
  f.setAttribute('allowtransparency','true');
  wrap.appendChild(f);
  s.parentNode.insertBefore(wrap, s.nextSibling);
})();
